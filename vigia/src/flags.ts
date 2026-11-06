const ON = /^(true|1|yes|on)$/i;
const OFF = /^(false|0|no|off)?$/i;

/** A `true`/`false` switch from the environment. Unset means the default; anything unrecognized stops the vigía. */
export function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim();
  if (ON.test(value)) return true;
  if (OFF.test(value)) return false;
  throw new Error(`${name} must be true or false, not ${JSON.stringify(raw)}`);
}
