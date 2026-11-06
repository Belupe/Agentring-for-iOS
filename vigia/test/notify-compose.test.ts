import { describe, expect, it } from "vitest";
import type { IncidentRecord } from "../src/detect/types.js";
import { alertEmail, recoveredEmail, recoveredMessage } from "../src/notify/compose.js";

const closed = (extra: Partial<IncidentRecord>): IncidentRecord =>
  ({
    id: "inc_1",
    service: "dockhand-old",
    tier: "P2",
    startedAt: Date.UTC(2026, 10, 5, 8, 11),
    cause: "dockhand-old is still running, but its health check fails.",
    evidence: [],
    affected: [],
    state: "closed",
    resolution: null,
    ...extra,
  }) as IncidentRecord;

describe("closing notices", () => {
  it("never says a removed service works again", () => {
    const i = closed({ outcome: "removed", resolution: "dockhand-old was removed after 459 min" });
    expect(recoveredMessage(i)).toBe("Closed without recovery: dockhand-old was removed after 459 min.");
    expect(recoveredEmail(i).subject).toBe("[Closed] dockhand-old removed");
    expect(recoveredEmail(i).body).not.toContain("working again");
  });

  it("names a stop by hand as such", () => {
    const i = closed({ outcome: "stopped", resolution: "dockhand-old was stopped by hand after 12 min" });
    expect(recoveredEmail(i).subject).toBe("[Closed] dockhand-old stopped by hand");
    expect(recoveredMessage(i)).toContain("Closed without recovery");
    expect(alertEmail(i, "Europe/Madrid").subject).toBe("[P2] Failed, now closed: dockhand-old");
  });

  it("keeps the old wording for a real recovery and for records without an outcome", () => {
    const i = closed({ outcome: "recovered", resolution: "Recovered on its own after 13 min" });
    expect(recoveredEmail(i).subject).toBe("[Resolved] dockhand-old");
    expect(recoveredMessage(i)).toBe("Resolved: dockhand-old is working again. Recovered on its own after 13 min");
    expect(recoveredEmail(closed({ resolution: "Recovered on its own after 2 min" })).subject).toBe("[Resolved] dockhand-old");
  });
});
