import { MODEL } from "./config.js";

/** Dollars per million tokens. */
interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

const OPUS_5_5: Rates = { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 };

/** A fallback hop bills at its own model's rates. Unknown models take the dearest current ones: the budget errs on the safe side. */
const RATES: Record<string, Rates> = {
  [MODEL]: OPUS_5_5,
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
};
const UNKNOWN_MODEL: Rates = { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 };

export const OUTPUT_USD_PER_TOKEN = OPUS_5_5.output / 1e6;
export const CACHE_READ_USD_PER_TOKEN = OPUS_5_5.cacheRead / 1e6;
export const CACHE_WRITE_USD_PER_TOKEN = OPUS_5_5.cacheWrite5m / 1e6;
export const INPUT_USD_PER_TOKEN = OPUS_5_5.input / 1e6;

export interface TokenUsage {
  input_tokens: number | null;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number } | null;
  iterations?: Array<TokenUsage & { type: string; model?: string }> | null;
}

export interface Tally {
  usd: number;
  /** What the same tokens would have cost with no cache at all: every input token at the base rate. */
  uncachedUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const emptyTally = (): Tally => ({ usd: 0, uncachedUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

export function addTally(a: Tally, b: Tally): Tally {
  return {
    usd: a.usd + b.usd,
    uncachedUsd: a.uncachedUsd + b.uncachedUsd,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

function priceOne(u: TokenUsage, rates: Rates): Tally {
  const input = u.input_tokens ?? 0;
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const usd =
    (input * rates.input + u.output_tokens * rates.output + read * rates.cacheRead + (write - write1h) * rates.cacheWrite5m + write1h * rates.cacheWrite1h) / 1e6;
  const uncachedUsd = ((input + read + write) * rates.input + u.output_tokens * rates.output) / 1e6;
  return { usd, uncachedUsd, inputTokens: input, outputTokens: u.output_tokens, cacheReadTokens: read, cacheWriteTokens: write };
}

/**
 * With a fallback, top-level usage covers only the attempt that produced the message;
 * `iterations` holds every attempt, and it is the conservative count for a decline too.
 */
export function priceUsage(u: TokenUsage, model: string): Tally {
  const attempts = u.iterations?.filter((i) => i.type === "message" || i.type === "fallback_message") ?? [];
  if (attempts.length === 0) return priceOne(u, RATES[model] ?? UNKNOWN_MODEL);
  return attempts.reduce((sum, a) => addTally(sum, priceOne(a, RATES[a.model ?? model] ?? UNKNOWN_MODEL)), emptyTally());
}

/** Negative when a short run paid more in cache writes than its reads gave back. */
export const savedPct = (t: Tally) => (t.uncachedUsd > 0 ? Math.round((1 - t.usd / t.uncachedUsd) * 100) : 0);

export const money = (usd: number) => `${usd.toFixed(2)} $`;
