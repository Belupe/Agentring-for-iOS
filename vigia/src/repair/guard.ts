import { posix } from "node:path";
import type { Brain, ServiceInfo } from "../contracts.js";
import { findSecret } from "../brain/secrets.js";
import { m } from "../i18n/index.js";
import { buildPolicy, type RepairPolicy } from "./policy.js";
import { TOOL_NAMES, validateInput } from "./tools.js";

const CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const UNIT = /^[A-Za-z0-9][A-Za-z0-9@_.:-]{0,127}\.service$/;

/** More than this and it's a loop, not a repair: a service restarted over and over stays down. */
const MAX_RESTARTS = 3;
const MAX_COMPOSE_UPS = 2;
const COMPOSE_NAME = /^(docker-)?compose[\w.-]*\.ya?ml$/i;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Kept in step with vigia-repair, which refuses them too. */
const DENIED_ENV =
  /^(NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|LD_.*|PATH|HOME|PYTHON.*|PERL5?OPT|PERL5LIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|BASH_ENV|ENV|GIT_.*|.*_PROXY|SSL_.*|COMPOSE_.*|DOCKER_.*)$/i;

const CONFIG_FILE = /(\.(ya?ml|toml|json|conf|cfg|ini|properties)|^Dockerfile(\..+)?|^Caddyfile|^nginx\.conf)$/;
const SENSITIVE_FILE =
  /^\.env|\.env\.|^env\.|\.(pem|key|crt|p12|pfx|kdbx)$|^id_(rsa|ed25519|ecdsa)|secret|credential|password|authorized_keys|known_hosts|^acme\.json$|token|service[-_]?account|keyfile|api[-_]?keys?\.|^auth\.json$|^users_database\.|htpasswd/i;
const SENSITIVE_DIR = /^(\.git|\.ssh|\.gnupg|\.docker|\.aws|\.kube|node_modules|secrets?|certs?|ssl)$/i;
/** "Config" that runs: a build script, a CI job, a process manager. Editing one is running code later. */
const EXECUTABLE_CONFIG =
  /^(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|tsconfig.*\.json|pyproject\.toml|poetry\.lock|composer\.json|cargo\.toml|deno\.jsonc?|pyvenv\.cfg|supervisord\.conf|uwsgi\.ini|php\.ini|ecosystem\.config\.json|\.gitlab-ci\.ya?ml|\.pre-commit-config\.yaml|dockerfile(\..+)?)$/i;
const EXECUTABLE_DIR = /^(\.github|\.gitlab|\.husky|\.vscode|\.devcontainer)$/i;

export interface RepairScope {
  service: string;
  info: ServiceInfo | undefined;
  /** Services whose logs and state can be read: the failing one, what it depends on and what it took down. */
  readable: ReadonlySet<string>;
  /** Canonical project directory from the Brain; without it no file can be touched. */
  projectRoot: string | undefined;
  /** Paths inside the project that the operator named in the Cerebro as safe to edit. Nothing else is. */
  editable: ReadonlySet<string>;
}

/** `approval` holds why the tool must first get the operator's signature. */
export type Verdict = { allow: true; approval?: string } | { allow: false; reason: string; invalid?: boolean };

const deny = (reason: string): Verdict => ({ allow: false, reason });

/** Runs before every tool, and nothing reaches the helper without passing it. Links are the helper's to refuse. */
export class ToolGuard {
  private readonly restarts = new Map<string, number>();
  private composeUps = 0;
  private readonly policy: RepairPolicy;

  constructor(
    private readonly deps: {
      brain: Brain;
      scope: RepairScope;
      /** True while a live call waits for `ask_user` or `no_doubts`: nothing else goes through until then. */
      doubtsOpen?: () => boolean;
      /** Protected units, containers and paths; the built-in defaults when absent. */
      policy?: RepairPolicy;
    },
  ) {
    this.policy = deps.policy ?? buildPolicy();
  }

  private async ownerName(target: string): Promise<string | undefined> {
    try {
      return (await this.deps.brain.ownerOf(target))?.name;
    } catch {
      return undefined;
    }
  }

  private async owned(target: string): Promise<Verdict> {
    const { service } = this.deps.scope;
    const owner = await this.ownerName(target);
    if (owner === service) return { allow: true };
    return deny(m().guard.notOwned(target, service, owner));
  }

  private async readable(target: string): Promise<Verdict> {
    const owner = await this.ownerName(target);
    if (owner !== undefined && this.deps.scope.readable.has(owner)) return { allow: true };
    return deny(m().guard.outOfScope(target, this.deps.scope.service));
  }

  private restartBudget(target: string): Verdict {
    const done = this.restarts.get(target) ?? 0;
    if (done >= MAX_RESTARTS) return deny(m().guard.restartBudget(target, done));
    this.restarts.set(target, done + 1);
    return { allow: true };
  }

  private async restart(target: string): Promise<Verdict> {
    const verdict = await this.owned(target);
    if (!verdict.allow) return verdict;
    const budget = this.restartBudget(target);
    if (!budget.allow || this.deps.scope.info?.tier !== "P1") return budget;
    return { allow: true, approval: m().guard.isP1(this.deps.scope.service) };
  }

  private async composeTarget(container: string): Promise<Verdict> {
    if (!CONTAINER.test(container)) return deny(m().guard.badContainer);
    if (this.policy.protectedContainer(container)) return deny(m().guard.notTouched(container));
    return this.owned(container);
  }

  private async envTarget(args: Record<string, string>): Promise<Verdict> {
    const { container, unit, name, value } = args;
    const t = m().guard;
    if ((container === undefined) === (unit === undefined)) return deny(t.containerOrUnit);
    if (!ENV_NAME.test(name!) || DENIED_ENV.test(name!)) return deny(t.envDenied(name!));
    if (value !== undefined && findSecret(value)) return deny(t.looksSecret);
    if (container !== undefined) return this.composeTarget(container);
    if (!UNIT.test(unit!)) return deny(t.badUnit);
    if (this.policy.protectedUnit(unit!)) return deny(t.notTouched(unit!));
    return this.owned(unit!);
  }

  private async configPath(path: string, edit: boolean): Promise<Verdict> {
    const { projectRoot, service, editable } = this.deps.scope;
    const t = m().guard;
    if (!projectRoot) return deny(t.noProjectRoot(service));
    if (!path.startsWith("/") || posix.normalize(path) !== path || /[\0\n]/.test(path)) return deny(t.badPath);
    if (!path.startsWith(`${projectRoot}/`)) return deny(t.outsideRoot(path, projectRoot));
    if (this.policy.excludedPath(path)) return deny(t.excludedPath(path));
    const relative = path.slice(projectRoot.length + 1);
    const segments = relative.split("/");
    const file = segments.pop() ?? "";
    if (segments.some((s) => SENSITIVE_DIR.test(s)) || SENSITIVE_FILE.test(file)) return deny(t.sensitiveFile(file));
    if (!CONFIG_FILE.test(file)) return deny(t.notConfig(file));
    if (!edit) return { allow: true };
    if (EXECUTABLE_CONFIG.test(file) || segments.some((s) => EXECUTABLE_DIR.test(s))) return deny(t.executableConfig(file));
    if (COMPOSE_NAME.test(file)) return deny(t.composeFile(file));
    return editable.has(relative) ? { allow: true } : { allow: true, approval: t.notEditable(relative, service) };
  }

  async check(name: string, input: unknown): Promise<Verdict> {
    const t = m().guard;
    if (!TOOL_NAMES.has(name)) return deny(t.toolNotAllowed(name));
    const invalid = validateInput(name, input);
    if (invalid) return { allow: false, reason: invalid, invalid: true };
    if (this.deps.doubtsOpen?.() && name !== "ask_user" && name !== "no_doubts") return deny(t.operatorOnCall);
    const args = input as Record<string, string>;
    switch (name) {
      case "docker_logs":
      case "docker_inspect":
        return CONTAINER.test(args.container!) ? this.readable(args.container!) : deny(t.badContainer);
      case "systemd_status":
      case "systemd_logs":
        return UNIT.test(args.unit!) ? this.readable(args.unit!) : deny(t.badUnit);
      case "restart_container":
        if (!CONTAINER.test(args.container!)) return deny(t.badContainer);
        if (this.policy.protectedContainer(args.container!)) return deny(t.notRestarted(args.container!));
        return this.restart(args.container!);
      case "restart_unit":
        if (!UNIT.test(args.unit!)) return deny(t.badUnit);
        if (this.policy.protectedUnit(args.unit!)) return deny(t.notRestarted(args.unit!));
        return this.restart(args.unit!);
      case "read_config":
        return this.configPath(args.path!, false);
      case "edit_config":
        if (findSecret(args.new_text!)) return deny(t.newTextSecret);
        if (args.new_text!.includes("***")) return deny(t.newTextMask);
        return this.configPath(args.path!, true);
      case "edit_compose":
        if (findSecret(args.new_text!)) return deny(t.composeSecret);
        if (args.new_text!.includes("***")) return deny(t.newTextMask);
        return this.composeTarget(args.container!);
      case "compose_up": {
        const verdict = await this.composeTarget(args.container!);
        if (!verdict.allow) return verdict;
        if (this.composeUps >= MAX_COMPOSE_UPS) return deny(t.composeUpLimit(this.composeUps));
        this.composeUps++;
        return verdict;
      }
      case "set_env_var":
        return this.envTarget(args);
      default:
        return { allow: true };
    }
  }
}
