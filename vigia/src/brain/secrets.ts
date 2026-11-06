const PATTERNS: { label: string; pattern: RegExp }[] = [
  { label: "JWT", pattern: /\beyJ[\w-]{8,}\.[\w-]{8,}\./ },
  { label: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "URL with credentials", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i },
  { label: "assigned secret", pattern: /\b[\w-]*(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key)[\w-]*\s*[=:]\s*["']?[^\s"']{6,}/i },
  { label: "provider token", pattern: /\b(?:ghp_|gho_|glpat-|xox[bpa]-|sk-[A-Za-z0-9]{16}|AKIA[0-9A-Z]{12})/ },
];

const OPAQUE = /[A-Za-z0-9+_=]{40,}/g;

function looksOpaque(text: string): boolean {
  return (text.match(OPAQUE) ?? []).some((run) => /[0-9]/.test(run) && /[A-Za-z]/.test(run));
}

/** Label of the secret-like content in `text`, if any. Naming a variable is fine, giving its value is not. */
export function findSecret(text: string): string | undefined {
  for (const { label, pattern } of PATTERNS) {
    if (pattern.test(text)) return label;
  }
  return looksOpaque(text) ? "opaque token" : undefined;
}

export class SecretRejected extends Error {}

export function assertNoSecret(text: string): void {
  const label = findSecret(text);
  // The rejected text stays out of the message so it can't reach logs.
  if (label) throw new SecretRejected(`Rejected: looks like a secret (${label}). The brain never stores secrets.`);
}
