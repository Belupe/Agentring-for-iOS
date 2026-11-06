import { connect } from "node:net";
import { m } from "../i18n/index.js";
import { composeProblems } from "./compose.js";
import { maskConfig } from "./masks.js";

const CALL_TIMEOUT_MS = 300_000;

export type HelperAnswer = Record<string, unknown>;

export interface HelperCaller {
  call(verb: string, args?: object, approval?: object): Promise<HelperAnswer>;
}

export interface ComposeCheck {
  violations: string[];
  changes: string[];
  hazards: string[];
  config_sha256: string;
}

export interface ComposePlan {
  container: string;
  path: string;
  content: string;
  expected: string;
  check: ComposeCheck;
}

export type EnvTarget = { container: string } | { unit: string };

/** One request per connection: the helper is a process per socket, started by systemd. */
export class SocketHelper implements HelperCaller {
  constructor(private readonly path: string) {}

  call(verb: string, args: object = {}, approval?: object): Promise<HelperAnswer> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.path);
      let body = "";
      const timer = setTimeout(() => socket.destroy(new Error(m().host.noAnswer(verb))), CALL_TIMEOUT_MS);
      timer.unref();
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify({ verb, args, ...(approval ? { approval } : {}) })}\n`));
      socket.on("data", (chunk: string) => (body += chunk));
      socket.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      socket.on("end", () => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(body) as HelperAnswer);
        } catch {
          reject(new Error(m().host.cutOff(verb)));
        }
      });
    });
  }
}

/**
 * The only door to the machine: named operations over the helper. It holds no shell, no
 * sudo and no credential of its own, so what a repair can do is what the helper's verbs do.
 */
export class RepairHost {
  constructor(private readonly helper: HelperCaller) {}

  private async ask(verb: string, args: object = {}, approval?: object): Promise<HelperAnswer> {
    const answer = await this.helper.call(verb, args, approval);
    if (answer.ok !== true) throw new Error(typeof answer.error === "string" ? answer.error : m().host.refuses(verb));
    return answer;
  }

  private async text(verb: string, args: object = {}, approval?: object): Promise<string> {
    return (await this.ask(verb, args, approval)).text as string;
  }

  dockerPs = () => this.text("docker_ps");
  dockerLogs = (container: string, tail: number | undefined) => this.text("docker_logs", { container, ...(tail === undefined ? {} : { tail }) });
  dockerInspect = (container: string) => this.text("docker_inspect", { container });
  dockerRestart = (container: string) => this.text("restart_container", { container });
  systemdStatus = (unit: string) => this.text("systemd_status", { unit });
  systemdLogs = (unit: string, lines: number | undefined) => this.text("systemd_logs", { unit, ...(lines === undefined ? {} : { lines }) });
  systemdRestart = (unit: string) => this.text("restart_unit", { unit });
  diskUsage = () => this.text("disk_usage");

  private async file(path: string): Promise<{ content: string; sha256: string }> {
    const { content, sha256 } = await this.ask("read_file", { path });
    return { content: content as string, sha256: sha256 as string };
  }

  readConfig = async (path: string) => (await this.file(path)).content;

  /** Against what Claude was shown too: counting on the raw file would reveal a masked secret, one guess at a time. */
  private edited(path: string, content: string, oldText: string, newText: string): string {
    const matches = maskConfig(content).includes(oldText) ? content.split(oldText).length - 1 : 0;
    if (matches !== 1) throw new Error(m().host.oldTextCount(matches, path));
    return content.replace(oldText, () => newText);
  }

  /** The hash holds the write to the file this was computed from. */
  async editConfig(path: string, oldText: string, newText: string): Promise<string> {
    const { content, sha256 } = await this.file(path);
    await this.ask("write_file", { path, content: this.edited(path, content, oldText, newText), expected_sha256: sha256 });
    return m().host.configEdited(path);
  }

  /** Validates the edit on a copy, before anyone is asked to approve it. Touches nothing. */
  async planCompose(container: string, oldText: string, newText: string): Promise<ComposePlan> {
    const { path, content: current, sha256 } = (await this.ask("compose_read", { container })) as { path: string; content: string; sha256: string };
    const content = this.edited(path, current, oldText, newText);
    const problems = composeProblems(content);
    if (problems.length > 0) throw new Error(m().host.composeUnusable(problems.join(", ")));
    const check = (await this.ask("compose_check", { container, file: path, content, expected_sha256: sha256 })) as unknown as ComposeCheck;
    if (check.violations.length > 0) throw new Error(m().host.composeViolations(check.violations.join(", ")));
    return { container, path, content, expected: sha256, check };
  }

  async applyCompose(plan: ComposePlan, approval: object): Promise<string> {
    await this.ask("compose_apply", { container: plan.container, file: plan.path, content: plan.content, expected_sha256: plan.expected }, approval);
    return m().host.composeApplied(plan.path);
  }

  async composeState(container: string): Promise<ComposeCheck> {
    const check = (await this.ask("compose_check", { container })) as unknown as ComposeCheck;
    if (check.violations.length > 0) throw new Error(m().host.diskViolations(check.violations.join(", ")));
    return check;
  }

  composeUp = (container: string, config: string, approval: object) => this.text("compose_up", { container, config_sha256: config }, approval);

  setEnvVar = (target: EnvTarget, name: string, value: string, approval: object) => this.text("set_env_var", { ...target, name, value }, approval);
}
