import { m } from "../i18n/index.js";

/** Roughly 2,700 tokens. What goes in a tool result is written to the cache at the dearest input rate. */
const MAX_RESULT_CHARS = 8_000;
/** For `full: true` and for files, whose exact text edit_config has to match. */
const MAX_FULL_CHARS = 40_000;
const MAX_LOG_CHARS = 5_000;
const LAST_LINES = 15;
/** A stack trace follows its error line without looking like one. */
const LINES_AFTER_ERROR = 3;
const FULL_TOOLS = new Set(["docker_logs", "docker_ps", "systemd_logs"]);

const VOLATILE = [
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g,
  /\b[A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2}\b/g,
  /\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  /\b[0-9a-f]{12,}\b/gi,
  /\b\d+(?:\.\d+)?(?:ns|µs|us|ms|s)\b/g,
  /\b\d{5,}\b/g,
];

const SERIOUS =
  /\b(?:err|eror|error|errors|warn|wrn|warning|fatal|panic|crit|critical|exception|traceback|fail|failed|failure|refused|denied|timeout|timed out|killed|oom|sigkill|sigterm|unhealthy|status[=:]"?5\d\d)\b|[a-z](?:Error|Exception)\b/i;
const MESSAGE = /\bmsg=(?:"[^"]*"|\S+)|"(?:msg|message)"\s*:\s*"[^"]*"/;
const LOGGER = /\b(?:logger|component|module)=\S+|"(?:logger|component)"\s*:\s*"[^"]*"/;
const LEVEL = /\b(?:level|lvl)=\S+|"level"\s*:\s*"[^"]*"/;

/** Structured loggers print their fields in random order, so routine lines compare by logger, level and message. */
function signature(line: string): string {
  const stable = VOLATILE.reduce((text, pattern) => text.replace(pattern, "#"), line);
  const message = MESSAGE.exec(stable)?.[0];
  if (message && !SERIOUS.test(line)) return `${LOGGER.exec(stable)?.[0] ?? ""}|${LEVEL.exec(stable)?.[0] ?? ""}|${message}`;
  return stable.split(/\s+/).sort().join(" ");
}

/** Consecutive near-identical lines become the latest of them with a count. Serious lines only merge when they say the same. */
export function collapseLines(lines: string[]): string[] {
  const out: string[] = [];
  let run: { key: string; line: string; count: number } | undefined;
  const flush = () => {
    if (run) out.push(run.count > 1 ? `${run.line} [×${run.count}]` : run.line);
  };
  for (const line of lines) {
    const key = signature(line);
    if (run?.key === key) {
      run.line = line;
      run.count++;
      continue;
    }
    flush();
    run = { key, line, count: 1 };
  }
  flush();
  return out;
}

function selectLines(lines: string[]): string[] {
  const keep = lines.map((_, i) => i >= lines.length - LAST_LINES);
  lines.forEach((line, i) => {
    if (SERIOUS.test(line)) keep.fill(true, i, Math.min(lines.length, i + 1 + LINES_AFTER_ERROR));
  });
  const out: string[] = [];
  let gap = 0;
  lines.forEach((line, i) => {
    if (!keep[i]) {
      gap++;
      return;
    }
    if (gap > 0) out.push(m().trim.omitted(gap));
    gap = 0;
    out.push(line);
  });
  return out;
}

export function compactLogs(text: string): string {
  const lines = text.replace(/\n+$/, "").split("\n");
  const collapsed = collapseLines(lines);
  const kept = collapsed.join("\n").length > MAX_LOG_CHARS ? selectLines(collapsed) : collapsed;
  const out = `${m().trim.compacted(lines.length, m().trim.fullHint)}\n${kept.join("\n")}`;
  return out.length < text.length ? out : text;
}

function capped(text: string, max: number, hint: string): string {
  if (text.length <= max) return text;
  return `${m().trim.capped(max, text.length, hint)}\n${text.slice(-max)}`;
}

/** Anything it can't read as `docker ps`'s table goes through as it came. */
async function trimPs(text: string, inScope: (container: string) => Promise<boolean>): Promise<string> {
  const [header, ...lines] = text.split("\n").filter((l) => l.trim());
  const rows = lines.map((l) => l.trim().split(/\s{2,}/));
  if (!header?.startsWith("NAMES") || rows.length === 0 || rows.some((r) => r.length < 3)) return text;
  const shown = await Promise.all(rows.map(async ([name, , status]) => !/^Up\b/.test(status!) || /unhealthy/i.test(status!) || (await inScope(name!))));
  const kept = rows.filter((_, i) => shown[i]).map(([name, image, status]) => `${name}\t${image}\t${status}`);
  return [...kept, m().trim.psMore(rows.length - kept.length)].join("\n");
}

/** Takes text already masked: cutting first could leave half a secret that no pattern matches. */
export async function trimOutput(name: string, input: Record<string, unknown>, text: string, inScope: (container: string) => Promise<boolean>): Promise<string> {
  if (name === "read_config" || input.full === true) return capped(text, MAX_FULL_CHARS, "");
  const hint = FULL_TOOLS.has(name) ? m().trim.fullHint : m().trim.askNarrower;
  if (name === "docker_ps") return capped(await trimPs(text, inScope), MAX_RESULT_CHARS, hint);
  if (name === "docker_logs" || name === "systemd_logs") return capped(compactLogs(text), MAX_RESULT_CHARS, hint);
  return capped(text, MAX_RESULT_CHARS, hint);
}
