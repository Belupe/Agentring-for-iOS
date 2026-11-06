import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildPolicy, checkoutDir, loadRepairPolicy } from "../src/repair/policy.js";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("repair policy checkout", () => {
  it("derives the checkout from the vigia's own location, whatever the folder is called", () => {
    const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
    expect(checkoutDir({})).toBe(repo);
    const policy = buildPolicy({}, checkoutDir({}));
    expect(policy.excludedPath(`${repo}/vigia/src/main.ts`)).toBe(true);
    expect(policy.excludedPath(`${repo}/data/relay/api_key`)).toBe(true);
    expect(policy.excludedPath(`${repo}/relay/src/main.ts`)).toBe(false);
  });

  it("uses AGENTRING_CHECKOUT when set, independent of projects_dir", () => {
    expect(checkoutDir({ AGENTRING_CHECKOUT: "/opt/ring/" })).toBe("/opt/ring");
    dir = mkdtempSync(join(tmpdir(), "vigia-policy-"));
    const policy = loadRepairPolicy({ VIGIA_REPAIR_POLICY_FILE: join(dir, "absent.json"), AGENTRING_CHECKOUT: "/opt/ring" });
    expect(policy.excludedPath("/opt/ring/deploy/native/install.sh")).toBe(true);
    expect(policy.excludedPath("/home/agentring/agentring-ios/deploy/native/install.sh")).toBe(false);
  });
});

describe("repair policy validation, as strict as the helper", () => {
  const checkout = "/srv/ring";

  it("rejects unknown keys at the top level and under protected", () => {
    expect(() => buildPolicy({ run_as: "agentring", extra: true } as never, checkout)).toThrow("unknown keys extra");
    expect(() => buildPolicy({ protected: { units: [], services: ["x"] } } as never, checkout)).toThrow("unknown keys protected.services");
  });

  it("rejects root and anything that is not a plain user name as run_as", () => {
    for (const runAs of ["root", "", "Agent", "a b", "../x", 7, null]) {
      expect(() => buildPolicy({ run_as: runAs }, checkout), String(runAs)).toThrow("run_as");
    }
    expect(buildPolicy({ run_as: "svc_1" }, checkout).runAs).toBe("svc_1");
  });

  it("rejects paths with empty, . or .. segments, like the helper's absolute_dir", () => {
    for (const bad of ["/", "relative", "/a/../b", "/a/./b", "/a//b", "/a\nb"]) {
      expect(() => buildPolicy({ projects_dir: bad }, checkout), bad).toThrow("projects_dir");
      expect(() => buildPolicy({ protected: { paths: [bad] } }, checkout), bad).toThrow("protected.paths");
    }
    expect(buildPolicy({ projects_dir: "/srv/apps/" }, checkout).projectsDir).toBe("/srv/apps");
  });

  it("fails closed on a file the helper would refuse", () => {
    dir = mkdtempSync(join(tmpdir(), "vigia-policy-"));
    const file = join(dir, "policy.json");
    for (const bad of ['{"run_as":"root"}', '{"unknown":1}', '{"protected":{"extra":[]}}', '{"protected":null}', '{"projects_dir":null}', "null", '{"protected":{"paths":["/a/../etc"]}}']) {
      writeFileSync(file, bad);
      expect(() => loadRepairPolicy({ VIGIA_REPAIR_POLICY_FILE: file, AGENTRING_CHECKOUT: checkout }), bad).toThrow("not a valid repair policy");
    }
  });
});
