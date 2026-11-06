import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Channel, NotifyRule, Tier } from "../contracts.js";
import { slotOf } from "./stats.js";
import {
  DEFAULT_SETTINGS,
  type Block,
  type BlockException,
  type BlockSource,
  type CalendarKind,
  type CalendarSettings,
  type DecisionReason,
  type DecisionRow,
  type Outcome,
  type OutcomeRow,
  type Recurrence,
} from "./types.js";
import { CALENDAR_TZ, type LocalDate, type Wall } from "./tz.js";

const MIGRATIONS: string[] = [
  `
  CREATE TABLE blocks (
    id TEXT PRIMARY KEY,
    calendar TEXT NOT NULL CHECK (calendar IN ('fixed','variable')),
    title TEXT NOT NULL,
    start TEXT NOT NULL,
    end TEXT NOT NULL,
    timezone TEXT NOT NULL,
    rule TEXT NOT NULL CHECK (rule IN ('do_not_disturb','important_only','normal')),
    recurrence TEXT,
    source TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE block_exceptions (
    block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('skip','override')),
    start TEXT,
    end TEXT,
    title TEXT,
    rule TEXT,
    PRIMARY KEY (block_id, date)
  );

  CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);

  CREATE TABLE outcomes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    weekday INTEGER NOT NULL,
    slot INTEGER NOT NULL
  );
  CREATE INDEX outcomes_slot ON outcomes(weekday, slot, at);
  CREATE INDEX outcomes_at ON outcomes(at);

  CREATE TABLE decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    tier TEXT NOT NULL,
    rule TEXT NOT NULL,
    block_id TEXT,
    block_title TEXT,
    answer_rate REAL,
    channels TEXT NOT NULL,
    reason TEXT NOT NULL,
    explanation TEXT NOT NULL
  );
  CREATE INDEX decisions_at ON decisions(at);

  CREATE TABLE dismissed_suggestions (id TEXT PRIMARY KEY, dismissed_at INTEGER NOT NULL);
  `,
];

const DECISIONS_KEPT = 1000;

export interface NewBlock {
  calendar: CalendarKind;
  title: string;
  start: Wall;
  end: Wall;
  rule: NotifyRule;
  recurrence: Recurrence | null;
  source: BlockSource;
}

interface BlockRow {
  id: string;
  calendar: CalendarKind;
  title: string;
  start: string;
  end: string;
  timezone: string;
  rule: NotifyRule;
  recurrence: string | null;
  source: BlockSource;
  created_at: number;
  updated_at: number;
}

interface ExceptionRow {
  block_id: string;
  date: string;
  kind: "skip" | "override";
  start: string | null;
  end: string | null;
  title: string | null;
  rule: NotifyRule | null;
}

function toException(r: ExceptionRow): BlockException {
  return {
    date: r.date,
    kind: r.kind,
    ...(r.start ? { start: r.start } : {}),
    ...(r.end ? { end: r.end } : {}),
    ...(r.title ? { title: r.title } : {}),
    ...(r.rule ? { rule: r.rule } : {}),
  };
}

export class CalendarStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    const { user_version: version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    for (let i = version; i < MIGRATIONS.length; i++) {
      this.db.exec(MIGRATIONS[i]!);
      this.db.exec(`PRAGMA user_version = ${i + 1}`);
    }
  }

  close(): void {
    this.db.close();
  }

  listBlocks(): Block[] {
    const rows = this.db.prepare("SELECT * FROM blocks ORDER BY start").all() as unknown as BlockRow[];
    const exceptions = this.db.prepare("SELECT * FROM block_exceptions").all() as unknown as ExceptionRow[];
    const byBlock = new Map<string, BlockException[]>();
    for (const e of exceptions) {
      if (!byBlock.has(e.block_id)) byBlock.set(e.block_id, []);
      byBlock.get(e.block_id)!.push(toException(e));
    }
    return rows.map((r) => this.toBlock(r, byBlock.get(r.id) ?? []));
  }

  getBlock(id: string): Block | undefined {
    const row = this.db.prepare("SELECT * FROM blocks WHERE id = ?").get(id) as BlockRow | undefined;
    if (!row) return undefined;
    const exceptions = this.db
      .prepare("SELECT * FROM block_exceptions WHERE block_id = ?")
      .all(id) as unknown as ExceptionRow[];
    return this.toBlock(row, exceptions.map(toException));
  }

  private toBlock(r: BlockRow, exceptions: BlockException[]): Block {
    return {
      id: r.id,
      calendar: r.calendar,
      title: r.title,
      start: r.start,
      end: r.end,
      timezone: r.timezone,
      rule: r.rule,
      recurrence: r.recurrence ? (JSON.parse(r.recurrence) as Recurrence) : null,
      exceptions,
      source: r.source,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  createBlock(input: NewBlock, now: number): Block {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO blocks (id, calendar, title, start, end, timezone, rule, recurrence, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.calendar,
        input.title,
        input.start,
        input.end,
        CALENDAR_TZ,
        input.rule,
        input.recurrence ? JSON.stringify(input.recurrence) : null,
        input.source,
        now,
        now,
      );
    return this.getBlock(id)!;
  }

  updateBlock(id: string, b: Omit<NewBlock, "source">, now: number): void {
    this.db
      .prepare(
        `UPDATE blocks SET calendar = ?, title = ?, start = ?, end = ?, rule = ?, recurrence = ?, updated_at = ? WHERE id = ?`,
      )
      .run(b.calendar, b.title, b.start, b.end, b.rule, b.recurrence ? JSON.stringify(b.recurrence) : null, now, id);
  }

  deleteBlock(id: string): boolean {
    return this.db.prepare("DELETE FROM blocks WHERE id = ?").run(id).changes > 0;
  }

  setException(blockId: string, e: BlockException): void {
    this.db
      .prepare(
        `INSERT INTO block_exceptions (block_id, date, kind, start, end, title, rule) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (block_id, date) DO UPDATE SET
           kind = excluded.kind, start = excluded.start, end = excluded.end, title = excluded.title, rule = excluded.rule`,
      )
      .run(blockId, e.date, e.kind, e.start ?? null, e.end ?? null, e.title ?? null, e.rule ?? null);
  }

  removeException(blockId: string, date: LocalDate): boolean {
    return (
      this.db.prepare("DELETE FROM block_exceptions WHERE block_id = ? AND date = ?").run(blockId, date).changes > 0
    );
  }

  clearExceptions(blockId: string): void {
    this.db.prepare("DELETE FROM block_exceptions WHERE block_id = ?").run(blockId);
  }

  getSettings(): CalendarSettings {
    const row = this.db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string } | undefined;
    return { ...DEFAULT_SETTINGS, ...(row ? (JSON.parse(row.value) as Partial<CalendarSettings>) : {}) };
  }

  updateSettings(patch: Partial<CalendarSettings>): CalendarSettings {
    const next = { ...this.getSettings(), ...patch };
    this.db
      .prepare("INSERT INTO settings (id, value) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(next));
    return next;
  }

  addOutcome(at: number, outcome: Outcome): void {
    const { weekday, slot } = slotOf(at);
    this.db.prepare("INSERT INTO outcomes (at, outcome, weekday, slot) VALUES (?, ?, ?, ?)").run(at, outcome, weekday, slot);
  }

  outcomesInSlot(weekday: number, slot: number, fromMs: number, toMs: number): OutcomeRow[] {
    return this.db
      .prepare("SELECT at, outcome FROM outcomes WHERE weekday = ? AND slot = ? AND at >= ? AND at <= ?")
      .all(weekday, slot, fromMs, toMs) as unknown as OutcomeRow[];
  }

  outcomesBetween(fromMs: number, toMs: number): OutcomeRow[] {
    return this.db
      .prepare("SELECT at, outcome FROM outcomes WHERE at >= ? AND at <= ?")
      .all(fromMs, toMs) as unknown as OutcomeRow[];
  }

  addDecision(d: Omit<DecisionRow, "id">): void {
    this.db
      .prepare(
        `INSERT INTO decisions (at, tier, rule, block_id, block_title, answer_rate, channels, reason, explanation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        d.at,
        d.tier,
        d.rule,
        d.blockId ?? null,
        d.blockTitle ?? null,
        d.answerRate ?? null,
        JSON.stringify(d.channels),
        d.reason,
        d.explanation,
      );
    this.db.prepare(`DELETE FROM decisions WHERE id <= (SELECT MAX(id) FROM decisions) - ?`).run(DECISIONS_KEPT);
  }

  listDecisions(limit: number): DecisionRow[] {
    const rows = this.db.prepare("SELECT * FROM decisions ORDER BY at DESC, id DESC LIMIT ?").all(limit) as unknown as {
      id: number;
      at: number;
      tier: Tier;
      rule: NotifyRule;
      block_id: string | null;
      block_title: string | null;
      answer_rate: number | null;
      channels: string;
      reason: DecisionReason;
      explanation: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      at: r.at,
      tier: r.tier,
      rule: r.rule,
      ...(r.block_id ? { blockId: r.block_id } : {}),
      ...(r.block_title ? { blockTitle: r.block_title } : {}),
      ...(r.answer_rate !== null ? { answerRate: r.answer_rate } : {}),
      channels: JSON.parse(r.channels) as Channel[],
      reason: r.reason,
      explanation: r.explanation,
    }));
  }

  dismissedSuggestions(): Set<string> {
    const rows = this.db.prepare("SELECT id FROM dismissed_suggestions").all() as unknown as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  dismissSuggestion(id: string, now: number): void {
    this.db.prepare("INSERT OR REPLACE INTO dismissed_suggestions (id, dismissed_at) VALUES (?, ?)").run(id, now);
  }
}
