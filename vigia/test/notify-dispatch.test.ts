import { afterEach, describe, expect, it } from "vitest";
import { Dispatcher, composeDigest } from "../src/notify/dispatch.js";
import { callReason } from "../src/notify/compose.js";
import type { IncidentRecord } from "../src/detect/types.js";
import { WAIT, down, harness, quietLog } from "./detect-fakes.js";

let h: ReturnType<typeof harness>;
afterEach(() => h?.cleanup());

async function fail(tier: "P1" | "P2" | "P3", voiceAi = false) {
  h = harness({}, voiceAi);
  h.brain.add("svc", tier, ["svc"]);
  h.probes.set("svc", "down");
  return () => {
    h.watcher.ingest(down("svc"));
    return h.step(WAIT);
  };
}

describe("decide then dispatch", () => {
  it("call channel rings, urgent for P1", async () => {
    const go = await fail("P1");
    h.notifier.outcome = "answered";
    await go();
    expect(h.notifier.calls).toHaveLength(1);
    expect(h.notifier.calls[0]!.urgent).toBe(true);
    expect(h.availability.records).toEqual(["answered"]);
  });

  it("a P2 call is not urgent", async () => {
    const go = await fail("P2");
    h.availability.channels.P2 = ["call"];
    h.notifier.outcome = "answered";
    await go();
    expect(h.notifier.calls[0]!.urgent).toBe(false);
  });

  it("message channel sends only a message", async () => {
    const go = await fail("P2");
    h.availability.channels.P2 = ["message"];
    await go();
    expect(h.notifier.messages).toHaveLength(1);
    expect(h.notifier.emails).toHaveLength(0);
    expect(h.notifier.calls).toHaveLength(0);
  });

  it("email channel sends only an email", async () => {
    const go = await fail("P2");
    h.availability.channels.P2 = ["email"];
    await go();
    expect(h.notifier.emails).toHaveLength(1);
    expect(h.notifier.messages).toHaveLength(0);
  });

  it("do not disturb: a P1 says to call when possible", async () => {
    const go = await fail("P1");
    h.availability.rule = "do_not_disturb";
    h.availability.channels.P1 = ["message", "email"];
    await go();
    expect(h.notifier.calls).toHaveLength(0);
    expect(h.notifier.messages[0]).toContain("call me when you can");
    expect(h.notifier.emails[0]!.subject).toBe("[P1] Down: svc");
  });

  it("daily_digest sends nothing now and queues the incident", async () => {
    const go = await fail("P3");
    await go();
    await h.step(3_600_000);
    expect(h.notifier.messages).toHaveLength(0);
    expect(h.notifier.emails).toHaveLength(0);
    expect(h.bitacora.digestPending()).toHaveLength(1);
  });

  it("records the decision in the incident log", async () => {
    const go = await fail("P2");
    await go();
    const events = h.bitacora.events(h.bitacora.open()[0]!.id);
    expect(events.find((e) => e.action === "decision")!.detail).toContain("rule normal");
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(["message_sent", "email_sent"]));
  });

  it("a broken calendar does not silence the alert", async () => {
    const go = await fail("P1");
    h.availability.decide = () => {
      throw new Error("calendar.db locked");
    };
    await go();
    expect(h.notifier.messages).toHaveLength(1);
    expect(h.notifier.emails).toHaveLength(1);
  });
});

describe("calls switched off", () => {
  it("never rings, and writes through message and email instead", async () => {
    h = harness({}, false, false);
    h.brain.add("svc", "P1", ["svc"]);
    h.probes.set("svc", "down");
    h.watcher.ingest(down("svc"));
    await h.step(WAIT);
    expect(h.notifier.calls).toHaveLength(0);
    expect(h.notifier.messages).toHaveLength(1);
    expect(h.notifier.emails).toHaveLength(1);
  });
});

describe("call outcomes", () => {
  it("a missed call falls back to a message with the summary", async () => {
    const go = await fail("P1");
    h.notifier.outcome = "missed";
    await go();
    expect(h.availability.records).toEqual(["missed"]);
    expect(h.notifier.messages).toHaveLength(1);
    expect(h.notifier.messages[0]).toContain("didn't pick up");
    expect(h.notifier.messages[0]).toContain("svc");
  });

  it("a declined call also leaves a message", async () => {
    const go = await fail("P1");
    h.notifier.outcome = "declined";
    await go();
    expect(h.availability.records).toEqual(["declined"]);
    expect(h.notifier.messages[0]).toContain("declined");
  });

  it("a failed call adds email and does not count against the statistics", async () => {
    const go = await fail("P1");
    h.notifier.outcome = "failed";
    await go();
    expect(h.availability.records).toEqual([]);
    expect(h.notifier.messages).toHaveLength(1);
    expect(h.notifier.emails).toHaveLength(1);
  });

  it("an answered call without voice AI still leaves the summary in writing", async () => {
    const go = await fail("P1", false);
    h.notifier.outcome = "answered";
    await go();
    expect(h.notifier.messages[0]).toContain("no voice yet");
  });

  it("an answered call with voice AI writes nothing", async () => {
    const go = await fail("P1", true);
    h.notifier.outcome = "answered";
    await go();
    expect(h.notifier.messages).toHaveLength(0);
  });

  it("the reason is short and is the first sentence", async () => {
    const reason = callReason({ cause: "app-supabase-db ran out of memory: the kernel killed the process. Also, the disk is at 96 %." } as IncidentRecord);
    expect(reason).toBe("app-supabase-db ran out of memory: the kernel killed the process.");
    expect(callReason({ cause: "x".repeat(400) } as IncidentRecord).length).toBeLessThanOrEqual(160);
  });
});

describe("channel failures", () => {
  it("email covers a failed message", async () => {
    const go = await fail("P2");
    h.availability.channels.P2 = ["message"];
    h.notifier.messageFails = true;
    await go();
    expect(h.notifier.emails).toHaveLength(1);
  });

  it("message covers a failed email", async () => {
    const go = await fail("P2");
    h.availability.channels.P2 = ["email"];
    h.notifier.emailFails = true;
    await go();
    expect(h.notifier.messages).toHaveLength(1);
  });

  it("retries when nothing got through, without calling again", async () => {
    const go = await fail("P1");
    h.notifier.outcome = "failed";
    h.notifier.messageFails = true;
    h.notifier.emailFails = true;
    await go();
    const id = h.bitacora.open()[0]!.id;
    expect(h.bitacora.get(id)!.undelivered).toBe(true);
    h.notifier.messageFails = false;
    await h.step(100_000);
    expect(h.notifier.messages).toHaveLength(0);
    await h.step(200_001);
    expect(h.notifier.messages).toHaveLength(1);
    expect(h.bitacora.get(id)!.undelivered).toBe(false);
    expect(h.notifier.calls).toHaveLength(1);
  });

  it("an incident that ended while unreachable is still reported, as past", async () => {
    const go = await fail("P2");
    h.notifier.messageFails = true;
    h.notifier.emailFails = true;
    await go();
    h.probes.set("svc", "up");
    await h.run(180_000);
    expect(h.bitacora.open()).toHaveLength(0);
    h.notifier.messageFails = false;
    await h.step(300_001);
    expect(h.notifier.messages[0]).toContain("it has already recovered");
    expect(h.bitacora.list(1)[0]!.recoveryOwed).toBe(false);
  });
});

describe("recovery notices", () => {
  it("follows the channels the user heard the failure on", async () => {
    const go = await fail("P2");
    h.availability.channels.P2 = ["email"];
    await go();
    h.probes.set("svc", "up");
    await h.run(180_000);
    expect(h.notifier.emails.at(-1)!.subject).toBe("[Resolved] svc");
    expect(h.notifier.messages).toHaveLength(0);
  });
});

describe("daily digest", () => {
  const atHour = (h_: number) => Date.UTC(2026, 9, 31, h_ - 1, 0, 0);

  it("waits for the hour, sends once a day and clears the queue", async () => {
    const go = await fail("P3");
    h.clock.ms = atHour(3);
    await go();
    expect(h.notifier.emails).toHaveLength(0);
    h.clock.ms = atHour(9);
    await h.step();
    expect(h.notifier.emails).toHaveLength(1);
    expect(h.notifier.emails[0]!.subject).toContain("Vigía daily summary");
    expect(h.notifier.messages).toHaveLength(1);
    expect(h.bitacora.digestPending()).toHaveLength(0);
    await h.step(3_600_000);
    expect(h.notifier.emails).toHaveLength(1);
  });

  it("carries Kuma notices", async () => {
    await fail("P3");
    h.clock.ms = atHour(9);
    h.watcher.ingest({ source: "kuma", state: "notice", kind: "url", resource: "Web", detail: "Certificate will expire in 13 days", at: atHour(7) });
    await h.step();
    expect(h.notifier.emails[0]!.body).toContain("Certificate will expire");
  });

  it("stays queued if nothing could be sent", async () => {
    const go = await fail("P3");
    h.clock.ms = atHour(3);
    await go();
    h.notifier.messageFails = true;
    h.notifier.emailFails = true;
    h.clock.ms = atHour(9);
    await h.step();
    expect(h.bitacora.digestPending()).toHaveLength(1);
    h.notifier.emailFails = false;
    await h.step(5_000);
    expect(h.notifier.emails).toHaveLength(0);
    await h.step(300_000);
    expect(h.notifier.emails).toHaveLength(1);
  });

  it("what arrives after today's slot waits for tomorrow", async () => {
    const go = await fail("P3");
    h.clock.ms = atHour(11);
    await go();
    await h.step(3_600_000);
    expect(h.notifier.emails).toHaveLength(0);
    h.clock.ms += 86_400_000;
    await h.step();
    expect(h.notifier.emails).toHaveLength(1);
  });

  it("sends nothing when there is nothing to say", async () => {
    await fail("P3");
    h.clock.ms = atHour(9);
    await h.step();
    expect(h.notifier.emails).toHaveLength(0);
  });

  it("composes in Spanish with a singular", () => {
    const { subject, short } = composeDigest([], [{ at: 0, kind: "notice", resource: "Web", text: "x" }], "2026-10-31");
    expect(subject).toBe("Vigía daily summary, 2026-10-31: 1 notice");
    expect(short).toContain("1 minor notice");
  });
});

it("keeps Dispatcher's queue alive after a job throws", async () => {
  h = harness();
  const d = new Dispatcher({
    notifier: h.notifier,
    availability: h.availability,
    bitacora: h.bitacora,
    clock: h.clock,
    log: quietLog,
    options: { voiceAi: false, retryMs: 1, timeZone: "Europe/Madrid", digestHour: 8 },
  });
  d.alert("does-not-exist");
  d.recovered("does-not-exist");
  await expect(d.idle()).resolves.toBeUndefined();
});
