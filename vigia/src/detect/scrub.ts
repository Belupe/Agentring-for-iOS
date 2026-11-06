const MASK = "***";
const MAX_LINE = 300;

const KEY = "(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth(?:orization)?|credentials?|cookie|session(?:[_-]?id)?|jwt|dsn|signature)";

const RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\b(authorization|proxy-authorization)(["']?\s*[:=]\s*["']?)(?:bearer|basic|token)?\s*[^\s"',;]+/gi, `$1$2${MASK}`],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]*:[^\s/@]+@/gi, `$1${MASK}@`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, MASK],
  [/\b(?:ak_|sk-|sk_live_|sk_test_|rk_|pk_live_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|whsec_|sb_secret_|sbp_|api-|SG\.)[A-Za-z0-9_.=-]{12,}/g, MASK],
  [new RegExp(`(["']?[\\w.-]*${KEY}[\\w.-]*["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&"'}\\]]+)`, "gi"), `$1${MASK}`],
  [/\b[A-Fa-f0-9]{40,}\b/g, MASK],
  [/(?<![A-Za-z0-9/+=_-])(?=[A-Za-z0-9/+=_-]*\d)(?=[A-Za-z0-9/+=_-]*[A-Z])(?=[A-Za-z0-9/+=_-]*[a-z])[A-Za-z0-9/+=_-]{32,}/g, MASK],
];

/** Removes anything that looks like a secret. Applied to all text that reaches the incident log. */
export function scrub(text: string): string {
  let out = text;
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}

/** Scrubs first: truncating before could leave half a secret that no longer matches. */
export function scrubLine(line: string): string {
  const clean = scrub(line).replace(/\s+/g, " ").trim();
  return clean.length > MAX_LINE ? `${clean.slice(0, MAX_LINE)}…` : clean;
}
