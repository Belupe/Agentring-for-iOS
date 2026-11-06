import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex, signedMessage } from "../src/repair/approvals.js";
import { composeProblems } from "../src/repair/compose.js";
import { BrainGraph } from "../src/repair/graph.js";
import { RepairHost, SocketHelper } from "../src/repair/host.js";
import { encodeObservation, decodeObservation } from "../src/brain/mcp-memory-store.js";
import type { GraphBrain } from "../src/brain/brain.js";

const NATIVE = resolve(import.meta.dirname, "../../deploy/native");
const python = ["python3", "/usr/bin/python3"].find((p) => {
  try {
    execFileSync(p, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});

describe.skipIf(!python)("the root helper", () => {
  it("passes its own tests", () => {
    const run = spawn(python!, ["-m", "unittest", "discover", "-s", join(NATIVE, "tests")], { stdio: "pipe" });
    return new Promise<void>((done, fail) => {
      let out = "";
      run.stderr.on("data", (d: Buffer) => (out += d));
      run.on("close", (code) => (code === 0 ? done() : fail(new Error(out))));
    });
  }, 60_000);
});

describe("the socket", () => {
  let server: Server | undefined;
  let dir: string | undefined;
  afterEach(() => {
    server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const listen = async (reply: (request: string) => string) => {
    dir = mkdtempSync(join(tmpdir(), "vigia-sock-"));
    const path = join(dir, "s");
    server = createServer((socket) => {
      let body = "";
      socket.on("data", (chunk) => {
        body += chunk.toString();
        if (body.endsWith("\n")) socket.end(reply(body));
      });
    });
    await new Promise<void>((done) => server!.listen(path, done));
    return path;
  };

  it("sends one line of JSON and reads one back", async () => {
    let seen = "";
    const path = await listen((request) => {
      seen = request;
      return '{"ok":true,"text":"hola"}\n';
    });
    expect(await new RepairHost(new SocketHelper(path)).dockerLogs("api", 5)).toBe("hola");
    expect(JSON.parse(seen)).toEqual({ verb: "docker_logs", args: { container: "api", tail: 5 } });
  });

  it("turns a refusal into an error for Claude", async () => {
    const path = await listen(() => '{"ok":false,"error":"is protected"}\n');
    await expect(new RepairHost(new SocketHelper(path)).dockerRestart("traefik")).rejects.toThrow("is protected");
  });

  it("fails when the helper hangs up without answering", async () => {
    const path = await listen(() => "");
    await expect(new SocketHelper(path).call("docker_ps")).rejects.toThrow("without answering");
  });

  it("fails when there is no helper", async () => {
    await expect(new SocketHelper("/no/such/socket").call("docker_ps")).rejects.toThrow();
    expect(existsSync("/no/such/socket")).toBe(false);
  });
});

describe("project facts from the Cerebro", () => {
  const entity = (...wire: string[]) => ({ name: "api", type: "service", observations: wire.map(decodeObservation) });
  const graph = (observations: ReturnType<typeof entity> | undefined) =>
    new BrainGraph(async () => ({ store: { getEntity: async () => observations } }) as unknown as GraphBrain);
  const stamped = (text: string, source: "collector" | "manual" | "incident" = "collector") => encodeObservation({ text, at: "2026-10-31", source });

  it("reads the stamped form the graph really stores", async () => {
    expect(await graph(entity(stamped("repo_path: /home/agentring/api"))).project("api")).toEqual({ root: "/home/agentring/api", editable: [] });
  });

  it("takes editable_files only from a person, and splits the list", async () => {
    expect((await graph(entity(stamped("editable_files: a.yml, conf/b.conf", "manual"))).project("api")).editable).toEqual(["a.yml", "conf/b.conf"]);
    expect((await graph(entity(stamped("editable_files: a.yml"))).project("api")).editable).toEqual([]);
  });

  it("ignores anything a repair wrote, even with the fact's own prefix", async () => {
    const forged = entity(stamped("repo_path: /home/agentring/api"), stamped("repo_path: /etc/ssh/x", "incident"), stamped("editable_files: package.json", "incident"));
    expect(await graph(forged).project("api")).toEqual({ root: "/home/agentring/api", editable: [] });
  });

  it("refuses a root so short it would put everything in scope, and an unknown service", async () => {
    expect((await graph(entity(stamped("repo_path: /home/agentring/"))).project("api")).root).toBeUndefined();
    expect(await graph(undefined).project("api")).toEqual({ root: undefined, editable: [] });
  });
});

describe("the first filter on a compose", () => {
  const service = "services:\n  web:\n    image: x:1\n";

  it("passes an ordinary file, anchors included", () => {
    expect(composeProblems(`x-common: &c\n  restart: always\n${service}    <<: *c\n    env_file: [.env, conf/app.env]\n`)).toEqual([]);
  });

  it.each([
    ["include: [other.yml]\n", "include"],
    ["volumes:\n  d:\n    driver_opts: {device: /}\n", "volumes.d: driver_opts"],
    ["secrets:\n  s:\n    file: /etc/shadow\n", "secrets.s: file outside the project"],
    ["configs:\n  s:\n    file: ../../x\n", "configs.s: file outside the project"],
  ])("refuses %j", (extra, problem) => {
    expect(composeProblems(`${service}${extra}`)).toContain(problem);
  });

  it.each([
    ["extends: {file: /etc/x.yml, service: a}", "web: extends"],
    ["build: .", "web: build"],
    ["env_file: /etc/shadow", "web: env_file outside the project"],
    ["env_file: [{path: ../x.env}]", "web: env_file outside the project"],
  ])("refuses %j in a service", (line, problem) => {
    expect(composeProblems(`${service}    ${line}\n`)).toContain(problem);
  });

  it("refuses what isn't a compose, a bomb of aliases and repeated keys", () => {
    expect(composeProblems("a: 1\n")[0]).toContain("services");
    expect(composeProblems("a: [\n")[0]).toContain("YAML");
    expect(composeProblems(`${service}services: {}\n`)[0]).toContain("YAML");
    const bomb = ["a: &a [x,x,x,x,x,x,x,x,x,x]", ...Array.from({ length: 8 }, (_, i) => `b${i}: &b${i} [${`*${i === 0 ? "a" : `b${i - 1}`},`.repeat(10)}]`), "services: {}"].join("\n");
    expect(composeProblems(bomb)[0]).toContain("YAML");
  });
});

describe.skipIf(!python)("the bytes a phone signs", () => {
  it("are the same for the vigía and for the helper", () => {
    const action = '{"verb":"compose_up","texto":"ñ"}';
    const script = `
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader("h", sys.argv[1])
spec = importlib.util.spec_from_loader("h", loader)
module = importlib.util.module_from_spec(spec)
loader.exec_module(module)
sys.stdout.buffer.write(module.signed_message(sys.argv[2], sys.argv[3]))`;
    const fromHelper = execFileSync(python!, ["-c", script, join(NATIVE, "vigia-repair"), action, "abc"]);
    expect(fromHelper.toString()).toBe(signedMessage("approve", action, "abc"));
    expect(signedMessage("approve", action, "abc").split("\n")).toEqual(["vigia-approval-v1", "approve", sha256Hex(action), "abc"]);
  });
});
