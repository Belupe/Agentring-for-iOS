import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { m } from "../i18n/index.js";
import { EVENT, actionLabel, normalizeAction, normalizeActor } from "./events.js";
import { scrub, scrubLine } from "./scrub.js";
import type { IncidentEvent, IncidentRecord, RepairRequest, RepairStatus } from "./types.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  state TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  closed_at INTEGER,
  undelivered INTEGER NOT NULL DEFAULT 0,
  digest_pending INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS incidents_state ON incidents (state, started_at);
CREATE INDEX IF NOT EXISTS incidents_service ON incidents (service, closed_at);
CREATE TABLE IF NOT EXISTS incident_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  by TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS incident_events_incident ON incident_events (incident_id, seq);
CREATE TABLE IF NOT EXISTS notes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  resource TEXT NOT NULL,
  text TEXT NOT NULL,
  digested INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS notes_at ON notes (at);
CREATE TABLE IF NOT EXISTS repair_requests (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  requested_by TEXT NOT NULL,
  note TEXT NOT NULL,
  status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS repair_requests_incident ON repair_requests (incident_id);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export interface Note {
  at: number;
  kind: "flap" | "notice" | "stop";
  resource: string;
  text: string;
}

const fmt = (ms: number | null, timeZone: string) =>
  ms === null ? "-" : new Date(ms).toLocaleString(m().locale, { timeZone, dateStyle: "short", timeStyle: "medium" });

/** SQLite is the record; the markdown files are a readable export, rewritten on every change, in the language of the moment. */
export class Bitacora {
  private readonly db: DatabaseSync;
  private readonly exportDir: string;

  constructor(
    dataDir: string,
    private readonly timeZone = "Europe/Madrid",
  ) {
    mkdirSync(dataDir, { recursive: true });
    this.exportDir = join(dataDir, "bitacora");
    mkdirSync(this.exportDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, "bitacora.db"));
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  private save(r: IncidentRecord): void {
    this.db
      .prepare(
        `INSERT INTO incidents (id, service, state, started_at, closed_at, undelivered, digest_pending, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET service = excluded.service, state = excluded.state, closed_at = excluded.closed_at,
           undelivered = excluded.undelivered, digest_pending = excluded.digest_pending, data = excluded.data`,
      )
      .run(r.id, r.service, r.state, r.startedAt, r.closedAt, r.undelivered ? 1 : 0, r.digestPending ? 1 : 0, JSON.stringify(r));
    this.exportMarkdown(r);
  }

  create(r: Omit<IncidentRecord, "id">): IncidentRecord {
    const record: IncidentRecord = { ...r, id: `inc_${randomUUID().replaceAll("-", "").slice(0, 16)}`, cause: scrub(r.cause), evidence: r.evidence.map(scrubLine) };
    this.save(record);
    return record;
  }

  /** Synchronous read-modify-write, so the watcher and a slow dispatch never overwrite each other. */
  patch(id: string, change: (r: IncidentRecord) => void): IncidentRecord {
    const r = this.get(id);
    if (!r) throw new Error(`incident ${id} not found`);
    change(r);
    r.cause = scrub(r.cause);
    r.evidence = r.evidence.map(scrubLine);
    this.save(r);
    return r;
  }

  private rows(sql: string, ...args: Array<string | number>): IncidentRecord[] {
    return (this.db.prepare(sql).all(...args) as Array<{ data: string }>).map((row) => JSON.parse(row.data) as IncidentRecord);
  }

  get(id: string): IncidentRecord | undefined {
    return this.rows("SELECT data FROM incidents WHERE id = ?", id)[0];
  }

  list(limit = 100, state?: string): IncidentRecord[] {
    return state
      ? this.rows("SELECT data FROM incidents WHERE state = ? ORDER BY started_at DESC LIMIT ?", state, limit)
      : this.rows("SELECT data FROM incidents ORDER BY started_at DESC LIMIT ?", limit);
  }

  open(): IncidentRecord[] {
    return this.rows("SELECT data FROM incidents WHERE state = 'open' ORDER BY started_at");
  }

  recentClosed(service: string, since: number): IncidentRecord | undefined {
    return this.rows("SELECT data FROM incidents WHERE service = ? AND state = 'closed' AND closed_at >= ? ORDER BY closed_at DESC LIMIT 1", service, since)[0];
  }

  undelivered(): IncidentRecord[] {
    return this.rows("SELECT data FROM incidents WHERE undelivered = 1");
  }

  digestPending(): IncidentRecord[] {
    return this.rows("SELECT data FROM incidents WHERE digest_pending = 1 ORDER BY started_at");
  }

  addEvent(incidentId: string, by: string, action: string, detail: string, at: number): void {
    this.db
      .prepare("INSERT INTO incident_events (incident_id, at, by, action, detail) VALUES (?, ?, ?, ?, ?)")
      .run(incidentId, at, by, action, scrub(detail));
    const r = this.get(incidentId);
    if (r) this.exportMarkdown(r);
  }

  events(incidentId: string): IncidentEvent[] {
    const rows = this.db
      .prepare("SELECT at, by, action, detail FROM incident_events WHERE incident_id = ? ORDER BY seq")
      .all(incidentId) as unknown as IncidentEvent[];
    return rows.map((e) => ({ ...e, by: normalizeActor(e.by), action: normalizeAction(e.action) }));
  }

  addNote(note: Note): void {
    this.db
      .prepare("INSERT INTO notes (at, kind, resource, text) VALUES (?, ?, ?, ?)")
      .run(note.at, note.kind, note.resource, scrub(note.text));
  }

  notes(since: number, kind?: Note["kind"]): Note[] {
    const sql = `SELECT at, kind, resource, text FROM notes WHERE at >= ?${kind ? " AND kind = ?" : ""} ORDER BY at DESC`;
    return (kind ? this.db.prepare(sql).all(since, kind) : this.db.prepare(sql).all(since)) as unknown as Note[];
  }

  undigestedNotes(): Note[] {
    return this.db
      .prepare("SELECT at, kind, resource, text FROM notes WHERE digested = 0 AND kind = 'notice' ORDER BY at")
      .all() as unknown as Note[];
  }

  markNotesDigested(before: number): void {
    this.db.prepare("UPDATE notes SET digested = 1 WHERE digested = 0 AND at < ?").run(before);
  }

  /** One live request per incident: pressing the button twice must not start two repairs. */
  requestRepair(incidentId: string, requestedBy: string, note: string, at: number): { request: RepairRequest; created: boolean } {
    const existing = this.repairs(incidentId).find((r) => r.status === "pending" || r.status === "running");
    if (existing) return { request: existing, created: false };
    const request: RepairRequest = {
      id: `rep_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      incidentId,
      requestedAt: at,
      requestedBy,
      note: scrub(note),
      status: "pending",
    };
    this.db
      .prepare("INSERT INTO repair_requests (id, incident_id, requested_at, requested_by, note, status) VALUES (?, ?, ?, ?, ?, ?)")
      .run(request.id, incidentId, at, requestedBy, request.note, request.status);
    this.addEvent(incidentId, requestedBy, EVENT.repairRequested, request.note || m().events.repairRequestedDefault, at);
    return { request, created: true };
  }

  setRepairStatus(id: string, status: RepairStatus): void {
    this.db.prepare("UPDATE repair_requests SET status = ? WHERE id = ?").run(status, id);
  }

  repairs(incidentId: string): RepairRequest[] {
    const rows = this.db
      .prepare("SELECT id, incident_id, requested_at, requested_by, note, status FROM repair_requests WHERE incident_id = ? ORDER BY requested_at")
      .all(incidentId) as Array<{ id: string; incident_id: string; requested_at: number; requested_by: string; note: string; status: RepairStatus }>;
    return rows.map((r) => ({ id: r.id, incidentId: r.incident_id, requestedAt: r.requested_at, requestedBy: r.requested_by, note: r.note, status: r.status }));
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  exportPath(r: Pick<IncidentRecord, "id" | "startedAt">): string {
    return join(this.exportDir, `${new Date(r.startedAt).toISOString().slice(0, 10)}-${r.id}.md`);
  }

  private exportMarkdown(r: IncidentRecord): void {
    const t = (ms: number | null) => fmt(ms, this.timeZone);
    const l = m().incidentLog;
    const lines = [
      `# ${r.service} (${r.tier})`,
      "",
      `- ${l.state}: ${r.state === "open" ? l.open : r.state === "closed" ? l.closed : l.mergedInto(r.mergedInto)}`,
      `- ${l.since}: ${t(r.startedAt)}`,
      `- ${l.until}: ${t(r.closedAt)}`,
      `- ${l.affects}: ${r.affected.join(", ") || r.service}`,
      ...(r.recurrences > 0 ? [`- ${l.recurrences(r.recurrences)}`] : []),
      ...(r.resolution ? [`- ${l.resolution}: ${r.resolution}`] : []),
      "",
      `## ${l.whatFell}`,
      "",
      r.cause,
      "",
      `## ${l.whatWasSeen}`,
      "",
      ...r.evidence.map((e) => `- ${e}`),
      "",
      `## ${l.whatWasDone}`,
      "",
      ...this.events(r.id).map((e) => `- ${t(e.at)}, ${e.by}: ${actionLabel(e.action)}${e.detail ? `. ${e.detail}` : ""}`),
      "",
    ];
    writeFileSync(this.exportPath(r), lines.join("\n"), { mode: 0o600 });
  }
}
