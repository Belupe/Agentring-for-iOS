import { scrub } from "../detect/scrub.js";

const MASK = "***";

/** Wider than the incident log's scrub: this text leaves the machine. */
const NAMED = /(pass|pwd|pw$|secret|token|key$|keys$|_key|apikey|auth|cred|cookie|salt|private|signature|dsn|pin$)/i;
const SPACE_SEPARATED = /^(\s*)([A-Za-z][\w.-]*)(\s+)(\S.*)$/;
const ASSIGNED = /^(\s*(?:- )?["']?)([\w.-]+)(["']?\s*[:=]\s*)(.*)$/;
/** Everything under these is masked by position, whatever its name: `env` lists can't be enumerated. */
const SECRET_BLOCK = /^(\s*)(?:- )?["']?(environment|env|secrets?|credentials)["']?\s*:\s*$/i;
const BLOCK_SCALAR = /^[|>][+-]?\d*\s*$/;
/** Values that tell Claude something and can't be a secret. */
const HARMLESS = /^["']?(true|false|yes|no|on|off|null|\d{1,5}|\$\{?[A-Za-z0-9_:-]+\}?)["']?,?$/i;

const LINE_RULES: Array<[RegExp, string]> = [
  [/(--?[\w-]*(?:pass|secret|token|key|auth)[\w-]*[\s=]+)\S+/gi, `$1${MASK}`],
  [/\b(requirepass|masterauth)\s+\S+/gi, `$1 ${MASK}`],
  [/\b([A-Z0-9_]*(?:KEY|PW|PIN|SALT))(\s*[:=]\s*)\S+/g, `$1$2${MASK}`],
  [/\b(cookie:\s*).*$/gim, `$1${MASK}`],
  [/\b[a-f0-9]{32,}\b/g, MASK],
];

/** For anything read from the server: logs, status, inspect. */
export function maskText(text: string): string {
  let out = scrub(text);
  for (const [pattern, replacement] of LINE_RULES) out = out.replace(pattern, replacement);
  return out;
}

const indentOf = (line: string) => /^\s*/.exec(line)?.[0].length ?? 0;

/** Keeps the name and hides the value. A multi-word value goes whole, not its first word. */
function maskAssignment(line: string): string {
  const assigned = ASSIGNED.exec(line);
  if (!assigned) return line.trim() ? `${/^\s*/.exec(line)?.[0] ?? ""}${MASK}` : line;
  const [, head, name, separator, value] = assigned as unknown as [string, string, string, string, string];
  return HARMLESS.test(value.trim()) || value.trim() === "" ? line : `${head}${name}${separator}${MASK}`;
}

/**
 * For files, which unlike logs have a structure to read: secrets there are often
 * short and unmarked (`DB_PW=abc`, `requirepass foo`, a block scalar), and no pattern finds them.
 */
export function maskConfig(text: string): string {
  const out: string[] = [];
  let blockIndent: number | undefined;
  let scalarIndent: number | undefined;
  for (const line of text.split("\n")) {
    const indent = indentOf(line);
    if (scalarIndent !== undefined) {
      if (!line.trim() || indent > scalarIndent) {
        out.push(line.trim() ? `${line.slice(0, indent)}${MASK}` : line);
        continue;
      }
      scalarIndent = undefined;
    }
    if (blockIndent !== undefined) {
      if (!line.trim() || indent > blockIndent) {
        out.push(maskAssignment(line));
        continue;
      }
      blockIndent = undefined;
    }
    const block = SECRET_BLOCK.exec(line);
    if (block) {
      blockIndent = block[1]!.length;
      out.push(line);
      continue;
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#") || trimmed.startsWith(";") || trimmed.startsWith("//")) {
      out.push(line);
      continue;
    }
    const assigned = ASSIGNED.exec(line);
    if (assigned && NAMED.test(assigned[2]!)) {
      if (BLOCK_SCALAR.test(assigned[4]!.trim())) scalarIndent = indent;
      out.push(`${assigned[1]}${assigned[2]}${assigned[3]}${MASK}`);
      continue;
    }
    const spaced = assigned ? undefined : SPACE_SEPARATED.exec(line);
    out.push(spaced && NAMED.test(spaced[2]!) ? `${spaced[1]}${spaced[2]}${spaced[3]}${MASK}` : line);
  }
  return maskText(out.join("\n"));
}
