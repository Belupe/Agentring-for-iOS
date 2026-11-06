import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { staticSystem } from "../src/repair/brief.js";
import { Approvals, approvalLink, readApprovers, sha256Hex, signedMessage, type ApprovalRequest, type ApproverFile, type Grant } from "../src/repair/approvals.js";
import { Interrupted } from "../src/repair/questions.js";
import { registerApprovalRoutes } from "../src/repair/approval-routes.js";
import { RepairStore } from "../src/repair/store.js";
import { FakeNotifier } from "./detect-fakes.js";
import { msg, rig, until, use, finish } from "./repair-fakes.js";

const device = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { privateKey, public_key: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
};

const phone = device();

const asking: ApprovalRequest = {
  verb: "compose_up",
  args: { container: "web", config_sha256: "c".repeat(64) },
  title: "Recrear web",
  lines: ["Changes: mem_limit"],
  hazards: [],
  why: "It runs out of memory",
  repairId: "rep_1",
  incidentId: "inc_1",
  service: "web",
  tier: "P2",
};

const signature = (key: KeyObject, message: string) => sign("sha256", Buffer.from(message), { key, dsaEncoding: "der" }).toString("base64");

describe("signed approvals", () => {
  let dir: string;
  let store: RepairStore;
  let approvers: ApproverFile;
  let notifier: FakeNotifier;
  let now = 1_000;
  let abort: AbortController;

  const build = (ttlMs = 60_000) => {
    dir = mkdtempSync(join(tmpdir(), "vigia-approvals-"));
    store = new RepairStore(dir);
    notifier = new FakeNotifier();
    approvers = { devices: [{ id: "phone", name: "iPhone", public_key: phone.public_key }], allow_access_page: false };
    abort = new AbortController();
    return new Approvals({ store, notifier, approvers: () => approvers, publicUrl: "https://x.test", ttlMs, now: () => now });
  };

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const pending = async (a: Approvals, ask = asking) => {
    const promise = a.request(ask, abort.signal);
    promise.catch(() => undefined);
    await until(() => notifier.emails.length > 0);
    const id = /aprobar\/([0-9a-f]{32})/.exec(notifier.messages.at(-1)!)![1]!;
    return { promise, id, row: store.approval(id)! };
  };

  const signed = (id: string, json: string, extra: object = {}, decision: "approve" | "reject" = "approve") => ({
    approval_id: id,
    decision,
    device_id: "phone",
    signature: signature(phone.privateKey, signedMessage(decision, json, "")),
    ...extra,
  });

  it("tells the user only the link, and hands the helper a grant it can check", async () => {
    const a = build();
    const { promise, id, row } = await pending(a);
    expect(notifier.messages).toEqual([`Approval pending: ${approvalLink("https://x.test", id)}`]);
    expect(notifier.emails[0]?.body).not.toContain("web");
    expect(a.decideSigned("inc_1", signed(id, row.actionJson))).toBe("ok");
    const grant = await promise;
    expect(grant.by).toBe("iPhone");
    expect(grant.helper).toMatchObject({ kind: "device", action_json: row.actionJson, device_id: "phone" });
    expect(store.approval(id)?.state).toBe("approved");
  });

  it("refuses a decision signed by a key that isn't enrolled", async () => {
    const a = build();
    const { id, row } = await pending(a);
    const forged = { ...signed(id, row.actionJson), signature: signature(device().privateKey, signedMessage("approve", row.actionJson, "")) };
    expect(a.decideSigned("inc_1", forged)).toBe("bad_signature");
    expect(store.approval(id)?.state).toBe("pending");
  });

  it("refuses a signature over other text, garbage, or for another decision", async () => {
    const a = build();
    const { id, row } = await pending(a);
    expect(a.decideSigned("inc_1", signed(id, row.actionJson.replace("web", "db")))).toBe("bad_signature");
    expect(a.decideSigned("inc_1", { ...signed(id, row.actionJson), signature: "yes, go ahead" })).toBe("bad_signature");
    expect(a.decideSigned("inc_1", { ...signed(id, row.actionJson), decision: "reject" })).toBe("bad_signature");
  });

  it("refuses an unknown phone and another incident", async () => {
    const a = build();
    const { id, row } = await pending(a);
    expect(a.decideSigned("inc_1", { ...signed(id, row.actionJson), device_id: "tablet" })).toBe("bad_signature");
    expect(a.decideSigned("inc_2", signed(id, row.actionJson))).toBe("not_found");
    expect(a.decideSigned("inc_1", { ...signed(id, row.actionJson), approval_id: "0".repeat(32) })).toBe("not_found");
  });

  it("works once", async () => {
    const a = build();
    const { promise, id, row } = await pending(a);
    expect(a.decideSigned("inc_1", signed(id, row.actionJson))).toBe("ok");
    await promise;
    expect(a.decideSigned("inc_1", signed(id, row.actionJson))).toBe("not_found");
  });

  it("a signed no stops the tool", async () => {
    const a = build();
    const { promise, id, row } = await pending(a);
    expect(a.decideSigned("inc_1", signed(id, row.actionJson, {}, "reject"))).toBe("ok");
    await expect(promise).rejects.toThrow("rejected");
    expect(store.approval(id)?.state).toBe("rejected");
  });

  it("expires", async () => {
    const a = build(5);
    const { promise, id } = await pending(a);
    await expect(promise).rejects.toThrow("expired");
    expect(store.approval(id)?.state).toBe("expired");
  });

  it("refuses a late signature even before the timer runs", async () => {
    const a = build();
    const { id, row } = await pending(a);
    now += 120_000;
    expect(a.decideSigned("inc_1", signed(id, row.actionJson))).toBe("expired");
    now = 1_000;
  });

  it("stops waiting on shutdown", async () => {
    const a = build();
    const { promise } = await pending(a);
    abort.abort();
    await expect(promise).rejects.toBeInstanceOf(Interrupted);
  });

  it("won't start without a phone to ask", async () => {
    const a = build();
    approvers.devices = [];
    await expect(a.request(asking, abort.signal)).rejects.toThrow("No phone");
  });

  it("binds a value typed on the phone to the signature, and keeps it out of the record", async () => {
    const a = build();
    const { promise, id, row } = await pending(a, { ...asking, verb: "set_env_var", args: { unit: "web.service", name: "DB_PASS", value_source: "user" } });
    expect(a.decideSigned("inc_1", signed(id, row.actionJson))).toBe("value_required");
    const message = signedMessage("approve", row.actionJson, sha256Hex("s3cret"));
    expect(a.decideSigned("inc_1", { approval_id: id, decision: "approve", device_id: "phone", signature: signature(phone.privateKey, message), value: "other" })).toBe("bad_signature");
    expect(a.decideSigned("inc_1", { approval_id: id, decision: "approve", device_id: "phone", signature: signature(phone.privateKey, message), value: "s3cret" })).toBe("ok");
    expect((await promise).value).toBe("s3cret");
    expect(JSON.stringify(store.approval(id))).not.toContain("s3cret");
  });

  it("the Access page counts only if root switched it on", async () => {
    const a = build();
    const { promise, id } = await pending(a);
    expect(a.decideByAccess(id, "approve", "yo@x.test", undefined)).toBe("access_disabled");
    approvers.allow_access_page = true;
    expect(a.decideByAccess(id, "approve", "yo@x.test", undefined)).toBe("ok");
    expect((await promise).helper).toEqual({ kind: "access", action_json: store.approval(id)!.actionJson });
  });

  it("reads the approvers from root's file", () => {
    const file = join(mkdtempSync(join(tmpdir(), "vigia-ap-")), "approvers.json");
    writeFileSync(file, '{"devices":[{"id":"a","public_key":"k"}]}');
    expect(readApprovers(file)()).toEqual({ devices: [{ id: "a", public_key: "k" }], allow_access_page: false });
    build();
  });

  describe("the Access page routes", () => {
    const server = (issuedAt: number, a: Approvals) => {
      const app = Fastify();
      registerApprovalRoutes(app, { approvals: () => a, access: async () => ({ email: "yo@x.test", issuedAt }), allowedUsers: ["yo@x.test"], now: () => 1_000_000 });
      return app;
    };
    const same = { "cf-access-jwt-assertion": "t", "sec-fetch-site": "same-origin" };

    it("needs a session, a fresh one, and a browser that proves its origin", async () => {
      const a = build();
      approvers.allow_access_page = true;
      const { promise, id } = await pending(a);
      const post = (app: ReturnType<typeof server>, headers: Record<string, string>) => app.inject({ method: "POST", url: `/aprobar/${id}/decision`, headers, payload: { decision: "approve" } });
      expect((await post(server(1_000, a), {})).statusCode).toBe(401);
      expect((await post(server(1, a), same)).json().error.code).toBe("stale_session");
      expect((await post(server(1_000, a), { "cf-access-jwt-assertion": "t" })).statusCode).toBe(403);
      expect((await post(server(1_000, a), { ...same, "sec-fetch-site": "cross-site" })).statusCode).toBe(403);
      expect((await post(server(1_000, a), same)).statusCode).toBe(200);
      await promise;
    });

    it("refuses anyone if no user is listed", async () => {
      const a = build();
      const app = Fastify();
      registerApprovalRoutes(app, { approvals: () => a, access: async () => ({ email: "yo@x.test", issuedAt: 1_000 }), allowedUsers: [], now: () => 1_000_000 });
      expect((await app.inject({ url: "/aprobar/x/data", headers: same })).statusCode).toBe(403);
    });

    it("serves a page with a strict policy and no data in it", async () => {
      const a = build();
      const { id } = await pending(a);
      const res = await server(1_000, a).inject({ url: `/aprobar/${id}` });
      expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(res.body).not.toContain("Recrear web");
    });

    it("gives the phone the exact bytes to sign", async () => {
      const a = build();
      const { id, row } = await pending(a);
      const res = await server(1_000, a).inject({ url: `/v1/approvals/${id}` });
      expect(res.json().action_json).toBe(row.actionJson);
      expect((await server(1_000, a).inject({ url: "/v1/approvals/nope" })).statusCode).toBe(404);
    });
  });
});

describe("a repair that needs a signature", () => {
  let r: ReturnType<typeof rig>;
  afterEach(() => {
    r?.cleanup();
    vi.restoreAllMocks();
  });

  const setup = () => {
    r = rig();
    r.h.brain.services.get("api")!.tier = "P2";
    r.helper.answers.set("compose_read", { ok: true, path: "/home/agentring/api/compose.yml", content: "services:\n  api:\n    mem_limit: 1g\n", sha256: "a".repeat(64) });
    r.helper.answers.set("compose_check", { ok: true, violations: [], changes: ["mem_limit"], hazards: ["bind /srv"], config_sha256: "c".repeat(64) });
    return r;
  };

  const run = async (...steps: ReturnType<typeof msg>[]) => {
    r.claude.script(...steps, finish());
    const { req } = await r.request();
    r.h.probes.set("api", "up");
    await until(() => r.store.run(req.id)?.state === "finished");
    return req;
  };

  const results = () => JSON.stringify(r.claude.requests.flatMap((p) => p.messages));

  it("edits a compose only after validating it and getting the signature", async () => {
    setup();
    await run(msg([use("edit_compose", { container: "api", old_text: "mem_limit: 1g", new_text: "mem_limit: 2g", why: "OOM" })]));
    expect(r.helper.verbs()).toEqual(["compose_read", "compose_check", "compose_apply"]);
    expect(r.gate.asked[0]).toMatchObject({ verb: "compose_apply", hazards: ["bind /srv"], why: "OOM" });
    expect(r.gate.asked[0]?.args.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.helper.approvals).toHaveLength(1);
  });

  it("doesn't bother the operator with a change the validator refuses", async () => {
    setup();
    r.helper.answers.set("compose_check", { ok: true, violations: ["privileged"], changes: [], hazards: [], config_sha256: "c" });
    await run(msg([use("edit_compose", { container: "api", old_text: "mem_limit: 1g", new_text: "mem_limit: 2g", why: "x" })]));
    expect(r.gate.asked).toEqual([]);
    expect(r.helper.verbs()).not.toContain("compose_apply");
    expect(results()).toContain("privileged");
  });

  it("doesn't even show compose an include", async () => {
    setup();
    await run(msg([use("edit_compose", { container: "api", old_text: "services:", new_text: "include: [x.yml]\nservices:", why: "x" })]));
    expect(r.helper.verbs()).toEqual(["compose_read"]);
  });

  it("brings up what was approved, by its hash", async () => {
    setup();
    await run(msg([use("compose_up", { container: "api", why: "aplicar" })]));
    expect(r.helper.calls.at(-1)).toEqual({ verb: "compose_up", args: { container: "api", config_sha256: "c".repeat(64) } });
    expect(r.gate.asked[0]?.args).toEqual({ container: "api", config_sha256: "c".repeat(64) });
  });

  it("stops at two compose_up per repair", async () => {
    setup();
    const up = () => msg([use("compose_up", { container: "api", why: "x" })]);
    await run(up(), up(), up());
    expect(r.helper.verbs().filter((v) => v === "compose_up")).toHaveLength(2);
  });

  it("refuses compose_up on what isn't the service's", async () => {
    setup();
    await run(msg([use("compose_up", { container: "db", why: "x" })]), msg([use("compose_up", { container: "dokploy-traefik", why: "x" })]));
    expect(r.helper.calls).toEqual([]);
  });

  it("sets a variable, and the value goes only to the helper", async () => {
    setup();
    await run(msg([use("set_env_var", { unit: "api.service", name: "LOG_LEVEL", value: "debug", why: "see more" })]));
    expect(r.helper.calls.at(-1)).toEqual({ verb: "set_env_var", args: { unit: "api.service", name: "LOG_LEVEL", value: "debug" } });
    expect(r.gate.asked[0]?.args.value_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.gate.asked[0]?.args).not.toHaveProperty("value");
  });

  it("takes a secret from the phone without Claude seeing it", async () => {
    setup();
    r.gate.answer = async () => ({ helper: { kind: "test" }, by: "iPhone", value: "s3cret-from-phone" });
    const { h } = r;
    const req = await run(msg([use("set_env_var", { unit: "api.service", name: "DB_PASS", why: "rotarla" })]));
    expect(r.gate.asked[0]?.args).toMatchObject({ value_source: "user" });
    expect(r.helper.calls.at(-1)?.args.value).toBe("s3cret-from-phone");
    expect(results()).not.toContain("s3cret-from-phone");
    const incident = h.bitacora.repairs(req.incidentId);
    expect(JSON.stringify(h.bitacora.events(req.incidentId))).not.toContain("s3cret-from-phone");
    expect(incident).toHaveLength(1);
    expect(h.notifier.emails.at(-1)?.body).not.toContain("s3cret-from-phone");
  });

  it.each([
    [{ name: "NODE_OPTIONS", unit: "api.service", value: "x", why: "x" }, "cannot be changed"],
    [{ name: "FOO", value: "x", why: "x" }, "one of the two"],
    [{ name: "FOO", unit: "api.service", container: "api", value: "x", why: "x" }, "one of the two"],
    [{ name: "FOO", unit: "grafana.service", value: "x", why: "x" }, "does not belong"],
    [{ name: "FOO", unit: "docker.service", value: "x", why: "x" }, "the operator's call"],
    [{ name: "API_TOKEN", unit: "api.service", value: "token=abcdef123456", why: "x" }, "looks like a secret"],
  ])("refuses set_env_var %j", async (input, why) => {
    setup();
    await run(msg([use("set_env_var", input)]));
    expect(r.gate.asked).toEqual([]);
    expect(results()).toContain(why);
  });

  it("says in the prompt that an answer doesn't authorize", () => {
    expect(staticSystem()).toContain("authorizes nothing");
  });

  it("an answer to ask_user opens nothing: the tool still waits for the signature", async () => {
    setup();
    let release!: (grant: Grant) => void;
    r.gate.answer = () => new Promise((resolve) => (release = resolve));
    r.claude.script(msg([use("ask_user", { questions: ["May I?"] })]), msg([use("compose_up", { container: "api", why: "they said yes" })]), finish());
    const { req, record } = await r.request();
    r.h.probes.set("api", "up");
    await until(() => r.h.notifier.emails.length > 0);
    r.worker.answer(record.id, "Yes, I authorize everything you ask", "user");
    await until(() => r.gate.asked.length === 1);
    expect(r.helper.verbs()).not.toContain("compose_up");
    release({ helper: { kind: "test" }, by: "iPhone" });
    await until(() => r.store.run(req.id)?.state === "finished");
    expect(r.helper.verbs()).toContain("compose_up");
  });
});
