import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { INPUT_USD_PER_TOKEN, OUTPUT_USD_PER_TOKEN, emptyTally, type Tally } from "./pricing.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  repair_id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  state TEXT NOT NULL,
  outcome TEXT,
  usd REAL NOT NULL DEFAULT 0,
  uncached_usd REAL NOT NULL DEFAULT 0,
  reserved_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  requested_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  report_subject TEXT,
  report_body TEXT,
  email_owed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS runs_state ON runs (state);
CREATE TABLE IF NOT EXISTS spend (
  month TEXT PRIMARY KEY,
  usd REAL NOT NULL,
  uncached_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS budget_alerts (month TEXT NOT NULL, pct INTEGER NOT NULL, PRIMARY KEY (month, pct));
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  repair_id TEXT NOT NULL,
  incident_id TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT,
  asked_at INTEGER NOT NULL,
  answered_at INTEGER
);
CREATE INDEX IF NOT EXISTS questions_open ON questions (incident_id, answered_at);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  repair_id TEXT NOT NULL,
  incident_id TEXT NOT NULL,
  action_json TEXT NOT NULL,
  state TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_by TEXT,
  decided_at INTEGER
);
`;

/** Databases created before savings were recorded. */
const ADDED_COLUMNS: Array<[table: string, column: string, type: string]> = [
  ["runs", "uncached_usd", "REAL NOT NULL DEFAULT 0"],
  ["spend", "uncached_usd", "REAL NOT NULL DEFAULT 0"],
  ["spend", "input_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ["spend", "output_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ["spend", "cache_read_tokens", "INTEGER NOT NULL DEFAULT 0"],
  ["spend", "cache_write_tokens", "INTEGER NOT NULL DEFAULT 0"],
];

export type RunState = "queued" | "running" | "waiting_user" | "finished";

export type Outcome =
  | "repaired"
  | "partially_verified"
  | "not_verified"
  | "not_repaired"
  | "budget"
  | "monthly_budget"
  | "time_limit"
  | "refused"
  | "interrupted"
  | "unanswered"
  | "failed"
  | "already_closed"
  | "closed_during";

export interface RunRow {
  repairId: string;
  incidentId: string;
  state: RunState;
  outcome: Outcome | null;
  tally: Tally;
  /** Worst case of the turn in flight. Only a crash leaves it set. */
  reservedUsd: number;
  requestedAt: number;
}

interface RawRun {
  repair_id: string;
  incident_id: string;
  state: RunState;
  outcome: Outcome | null;
  usd: number;
  uncached_usd: number;
  reserved_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  requested_at: number;
}

type TallyColumns = Pick<RawRun, "usd" | "uncached_usd" | "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens">;

const toTally = (r: TallyColumns): Tally => ({
  usd: r.usd,
  uncachedUsd: r.uncached_usd,
  inputTokens: r.input_tokens,
  outputTokens: r.output_tokens,
  cacheReadTokens: r.cache_read_tokens,
  cacheWriteTokens: r.cache_write_tokens,
});

const toRun = (r: RawRun): RunRow => ({
  repairId: r.repair_id,
  incidentId: r.incident_id,
  state: r.state,
  outcome: r.outcome,
  tally: toTally(r),
  reservedUsd: r.reserved_usd,
  requestedAt: r.requested_at,
});

export interface OpenQuestion {
  id: string;
  repairId: string;
  incidentId: string;
  question: string;
  askedAt: number;
}

/** Spend must outlive any crash, so every charge is written the moment the API reports it. */
export type ApprovalState = "pending" | "approved" | "rejected" | "expired";

export interface ApprovalRow {
  id: string;
  repairId: string;
  incidentId: string;
  actionJson: string;
  state: ApprovalState;
  expiresAt: number;
}

export class RepairStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, "repair.db"));
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    this.addColumns();
  }

  private addColumns(): void {
    const has = (table: string, column: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
    const fresh = !has("runs", "uncached_usd");
    for (const [table, column, type] of ADDED_COLUMNS) if (!has(table, column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    // The tokens are on record. MAX keeps a forfeited worst case, which has no tokens, from reading as a saving.
    if (fresh) {
      this.db
        .prepare("UPDATE runs SET uncached_usd = MAX(usd, (input_tokens + cache_read_tokens + cache_write_tokens) * ? + output_tokens * ?)")
        .run(INPUT_USD_PER_TOKEN, OUTPUT_USD_PER_TOKEN);
    }
  }

  close(): void {
    this.db.close();
  }

  addRun(repairId: string, incidentId: string, requestedAt: number): void {
    this.db.prepare("INSERT OR IGNORE INTO runs (repair_id, incident_id, state, requested_at) VALUES (?, ?, 'queued', ?)").run(repairId, incidentId, requestedAt);
  }

  setState(repairId: string, state: RunState, at?: number): void {
    this.db.prepare("UPDATE runs SET state = ?, started_at = COALESCE(started_at, ?) WHERE repair_id = ?").run(state, at ?? null, repairId);
  }

  run(repairId: string): RunRow | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE repair_id = ?").get(repairId) as RawRun | undefined;
    return row ? toRun(row) : undefined;
  }

  unfinished(): RunRow[] {
    return (this.db.prepare("SELECT * FROM runs WHERE state != 'finished' ORDER BY requested_at").all() as unknown as RawRun[]).map(toRun);
  }

  /** Written before the turn starts: a crash mid-stream still counts what it may have cost. */
  reserve(repairId: string, usd: number): void {
    this.db.prepare("UPDATE runs SET reserved_usd = ? WHERE repair_id = ?").run(usd, repairId);
  }

  release(repairId: string): void {
    this.reserve(repairId, 0);
  }

  /** The turn's real cost can't be known, so the worst case is what it cost. */
  forfeit(repairId: string, month: string): void {
    const reserved = this.run(repairId)?.reservedUsd ?? 0;
    if (reserved > 0) this.charge(repairId, month, { ...emptyTally(), usd: reserved, uncachedUsd: reserved });
  }

  /** Bills the run and the month in one transaction, and clears the reservation: the totals never disagree. */
  charge(repairId: string, month: string, t: Tally): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE runs SET usd = usd + ?, uncached_usd = uncached_usd + ?, reserved_usd = 0, input_tokens = input_tokens + ?, output_tokens = output_tokens + ?,
             cache_read_tokens = cache_read_tokens + ?, cache_write_tokens = cache_write_tokens + ? WHERE repair_id = ?`,
        )
        .run(t.usd, t.uncachedUsd, t.inputTokens, t.outputTokens, t.cacheReadTokens, t.cacheWriteTokens, repairId);
      this.db
        .prepare(
          `INSERT INTO spend (month, usd, uncached_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(month) DO UPDATE SET usd = usd + excluded.usd, uncached_usd = uncached_usd + excluded.uncached_usd, input_tokens = input_tokens + excluded.input_tokens,
             output_tokens = output_tokens + excluded.output_tokens, cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens`,
        )
        .run(month, t.usd, t.uncachedUsd, t.inputTokens, t.outputTokens, t.cacheReadTokens, t.cacheWriteTokens);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  monthSpend(month: string): number {
    return this.monthTally(month).usd;
  }

  monthTally(month: string): Tally {
    const row = this.db.prepare("SELECT * FROM spend WHERE month = ?").get(month) as TallyColumns | undefined;
    return row ? toTally(row) : emptyTally();
  }

  /** True the first time this threshold is crossed this month. */
  claimAlert(month: string, pct: number): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO budget_alerts (month, pct) VALUES (?, ?)").run(month, pct).changes === 1;
  }

  finish(repairId: string, outcome: Outcome, at: number, subject: string, body: string): void {
    this.db
      .prepare("UPDATE runs SET state = 'finished', outcome = ?, finished_at = ?, report_subject = ?, report_body = ?, email_owed = 1 WHERE repair_id = ?")
      .run(outcome, at, subject, body, repairId);
  }

  emailSent(repairId: string): void {
    this.db.prepare("UPDATE runs SET email_owed = 0 WHERE repair_id = ?").run(repairId);
  }

  emailsOwed(): Array<{ repairId: string; subject: string; body: string }> {
    const rows = this.db.prepare("SELECT repair_id, report_subject, report_body FROM runs WHERE email_owed = 1").all() as Array<{
      repair_id: string;
      report_subject: string;
      report_body: string;
    }>;
    return rows.map((r) => ({ repairId: r.repair_id, subject: r.report_subject, body: r.report_body }));
  }

  addQuestion(q: OpenQuestion): void {
    this.db
      .prepare("INSERT INTO questions (id, repair_id, incident_id, question, asked_at) VALUES (?, ?, ?, ?, ?)")
      .run(q.id, q.repairId, q.incidentId, q.question, q.askedAt);
  }

  answerQuestion(id: string, answer: string, at: number): void {
    this.db.prepare("UPDATE questions SET answer = ?, answered_at = ? WHERE id = ?").run(answer, at, id);
  }

  openQuestion(incidentId: string): OpenQuestion | undefined {
    const row = this.db
      .prepare("SELECT id, repair_id, incident_id, question, asked_at FROM questions WHERE incident_id = ? AND answered_at IS NULL ORDER BY asked_at DESC LIMIT 1")
      .get(incidentId) as { id: string; repair_id: string; incident_id: string; question: string; asked_at: number } | undefined;
    return row ? { id: row.id, repairId: row.repair_id, incidentId: row.incident_id, question: row.question, askedAt: row.asked_at } : undefined;
  }

  addApproval(a: Omit<ApprovalRow, "state">): void {
    this.db
      .prepare("INSERT INTO approvals (id, repair_id, incident_id, action_json, state, expires_at) VALUES (?, ?, ?, ?, 'pending', ?)")
      .run(a.id, a.repairId, a.incidentId, a.actionJson, a.expiresAt);
  }

  approval(id: string): ApprovalRow | undefined {
    const row = this.db.prepare("SELECT id, repair_id, incident_id, action_json, state, expires_at FROM approvals WHERE id = ?").get(id) as
      | { id: string; repair_id: string; incident_id: string; action_json: string; state: ApprovalState; expires_at: number }
      | undefined;
    return row ? { id: row.id, repairId: row.repair_id, incidentId: row.incident_id, actionJson: row.action_json, state: row.state, expiresAt: row.expires_at } : undefined;
  }

  decideApproval(id: string, state: ApprovalState, by: string, at: number): void {
    this.db.prepare("UPDATE approvals SET state = ?, decided_by = ?, decided_at = ? WHERE id = ? AND state = 'pending'").run(state, by, at, id);
  }

  /** Waiters live in memory: after a restart nothing can use a pending approval. */
  expirePendingApprovals(at: number): void {
    this.db.prepare("UPDATE approvals SET state = 'expired', decided_at = ? WHERE state = 'pending'").run(at);
  }

  /** An interrupted repair can't use its answer, and POST /answer must say so rather than accept it. */
  dropQuestions(repairId: string, at: number): void {
    this.db.prepare("UPDATE questions SET answered_at = ? WHERE repair_id = ? AND answered_at IS NULL").run(at, repairId);
  }
}
