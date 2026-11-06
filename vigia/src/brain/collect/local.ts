import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { promisify } from "node:util";
import { ENV_HINT } from "./build.js";
import type { LocalInventory, RawContainer, RawDatabase, RawListener, RawProjectDir, RawUnit } from "./types.js";

export type Exec = (command: string, args: string[]) => Promise<string>;
export type ReadText = (path: string) => Promise<string | undefined>;

const run = promisify(execFile);

export const defaultExec: Exec = async (command, args) => {
  const { stdout } = await run(command, args, { maxBuffer: 64 * 1024 * 1024 });
  return stdout;
};

const defaultRead: ReadText = (path) => readFile(path, "utf8").catch(() => undefined);

const COMPOSE = "com.docker.compose";
const CUSTOM_UNIT_DIR = "/etc/systemd/system/";

interface DockerInspect {
  Name: string;
  RestartCount?: number;
  State: { Status: string; Health?: { Status: string } };
  Config: { Image: string; Labels?: Record<string, string> | null; Env?: string[] | null };
  HostConfig: { RestartPolicy?: { Name?: string } };
  NetworkSettings: {
    Networks?: Record<string, unknown> | null;
    Ports?: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
  };
  Mounts?: { Name?: string; Source?: string; Destination: string }[];
}

function envName(entry: string): string {
  return entry.split("=", 1)[0] as string;
}

/** The one place Docker config is read. Env values, the command line and other labels stop here. */
export function sanitizeContainer(inspect: DockerInspect): RawContainer {
  const labels = inspect.Config.Labels ?? {};
  const ports: string[] = [];
  for (const [port, bindings] of Object.entries(inspect.NetworkSettings.Ports ?? {})) {
    for (const { HostIp, HostPort } of bindings ?? []) {
      if (!HostIp.startsWith(":")) ports.push(`${HostIp}:${HostPort}->${port}`);
    }
  }
  const anonymous = /^[0-9a-f]{64}$/;
  const mounts = (inspect.Mounts ?? [])
    .filter(({ Name }) => !Name || !anonymous.test(Name))
    .map(({ Name, Source, Destination }) => `${Name ?? Source}>${Destination}`);
  const dependsOn = labels[`${COMPOSE}.depends_on`];
  const project = labels[`${COMPOSE}.project`];
  const service = labels[`${COMPOSE}.service`];
  const workdir = labels[`${COMPOSE}.project.working_dir`];
  const health = inspect.State.Health?.Status;
  const envNames = [...new Set((inspect.Config.Env ?? []).map(envName))].filter((name) => ENV_HINT.test(name)).sort();
  return {
    name: inspect.Name.replace(/^\//, ""),
    image: inspect.Config.Image.split("@")[0] as string,
    state: inspect.State.Status,
    ...(health ? { health } : {}),
    ...(inspect.HostConfig.RestartPolicy?.Name ? { restartPolicy: inspect.HostConfig.RestartPolicy.Name } : {}),
    ...(inspect.RestartCount ? { restartCount: inspect.RestartCount } : {}),
    ...(project ? { composeProject: project } : {}),
    ...(service ? { composeService: service } : {}),
    ...(workdir ? { composeWorkdir: workdir } : {}),
    ...(dependsOn ? { composeDependsOn: dependsOn.split(",").map((entry) => entry.split(":")[0] as string) } : {}),
    networks: Object.keys(inspect.NetworkSettings.Networks ?? {}),
    ...(ports.length > 0 ? { ports } : {}),
    ...(mounts.length > 0 ? { mounts } : {}),
    ...(envNames.length > 0 ? { envNames } : {}),
  };
}

export async function collectContainers(exec: Exec): Promise<RawContainer[]> {
  const ids = (await exec("docker", ["ps", "-aq"])).split("\n").filter(Boolean);
  if (ids.length === 0) return [];
  const inspected = JSON.parse(await exec("docker", ["inspect", ...ids])) as DockerInspect[];
  return inspected.map(sanitizeContainer);
}

function properties(output: string): Map<string, string> {
  return new Map(
    output
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index), line.slice(index + 1)] as [string, string];
      }),
  );
}

export function envNamesIn(content: string): string[] {
  const names = [...content.matchAll(/^(?:export\s+)?([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1] as string);
  return [...new Set(names)].filter((name) => ENV_HINT.test(name)).sort();
}

export async function collectUnits(exec: Exec, read: ReadText, extraUnits: string[]): Promise<RawUnit[]> {
  const listing = await exec("systemctl", ["list-unit-files", "--type=service", "--no-legend", "--plain"]);
  const names = listing.split("\n").map((line) => line.split(/\s+/)[0] as string).filter((name) => name.endsWith(".service") && !name.includes("@.service"));
  const units: RawUnit[] = [];
  for (const name of [...names, ...extraUnits]) {
    const show = properties(
      await exec("systemctl", ["show", name, "-p", "Id,ActiveState,SubState,UnitFileState,User,WorkingDirectory,Requires,After,FragmentPath"]),
    );
    if (!extraUnits.includes(name) && !show.get("FragmentPath")?.startsWith(CUSTOM_UNIT_DIR)) continue;
    const workingDirectory = show.get("WorkingDirectory");
    const envFile = workingDirectory ? await read(`${workingDirectory}/.env`) : undefined;
    const envNames = envFile ? envNamesIn(envFile) : [];
    const user = show.get("User");
    units.push({
      name,
      active: show.get("ActiveState") ?? "unknown",
      sub: show.get("SubState") ?? "unknown",
      enabled: show.get("UnitFileState") ?? "unknown",
      ...(workingDirectory ? { workingDirectory } : {}),
      ...(user ? { user } : {}),
      requires: (show.get("Requires") ?? "").split(" ").filter((unit) => unit.endsWith(".service")),
      after: (show.get("After") ?? "").split(" ").filter((unit) => unit.endsWith(".service")),
      ...(envNames.length > 0 ? { envNames } : {}),
    });
  }
  return units;
}

export async function collectListeners(exec: Exec): Promise<RawListener[]> {
  const output = await exec("sudo", ["ss", "-tulnpH"]);
  const listeners: RawListener[] = [];
  for (const line of output.split("\n").filter(Boolean)) {
    const fields = line.trim().split(/\s+/);
    const match = /^(.*):(\d+)$/.exec(fields[4] ?? "");
    if (!match) continue;
    const pid = /pid=(\d+)/.exec(line)?.[1];
    const unit = pid ? (await exec("ps", ["-o", "unit=", "-p", pid])).trim() : undefined;
    listeners.push({
      proto: fields[0] as string,
      address: (match[1] as string).replace(/%.*$/, ""),
      port: Number(match[2]),
      ...(unit?.endsWith(".service") && unit !== "docker.service" ? { unit } : {}),
    });
  }
  return listeners;
}

export async function collectDatabases(exec: Exec, cluster: string): Promise<RawDatabase[]> {
  const listing = await exec("sudo", ["-u", "postgres", "psql", "-Atc", "select datname from pg_database where not datistemplate"]);
  return listing.split("\n").filter((name) => name && name !== "postgres").map((name) => ({ cluster, name }));
}

export async function collectProjectDirs(exec: Exec, root: string): Promise<RawProjectDir[]> {
  const listing = await exec("find", [root, "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-not", "-name", ".*"]);
  return listing.split("\n").filter(Boolean).sort().map((path) => ({ path }));
}

/** `projectsDir` is where project checkouts live, the repair policy's projects_dir. */
export async function collectLocal(extraUnits: string[], projectsDir: string, exec: Exec = defaultExec, read: ReadText = defaultRead): Promise<LocalInventory> {
  return {
    hostName: hostname(),
    containers: await collectContainers(exec),
    units: await collectUnits(exec, read, extraUnits),
    listeners: await collectListeners(exec),
    databases: await collectDatabases(exec, "postgresql@18-main"),
    projectDirs: await collectProjectDirs(exec, projectsDir),
  };
}
