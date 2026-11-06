import { m } from "../i18n/index.js";
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { AccessRejected, accessVerifier, type AccessVerifier } from "./access.js";
import { ApiError } from "./errors.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest();

export interface CalendarAuthConfig {
  /** Machine clients: `Authorization: Bearer <key>`. */
  apiKey?: string;
  /** People: the JWT Cloudflare Access adds to each request. Off without VIGIA_ACCESS_TEAM and VIGIA_ACCESS_AUD. */
  verifyAccess?: AccessVerifier;
  /** Lowercase emails. Empty: anyone the Access policy lets through. */
  allowedUsers: string[];
}

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): CalendarAuthConfig {
  const { VIGIA_ACCESS_TEAM: team, VIGIA_ACCESS_AUD: aud } = env;
  return {
    ...(env.VIGIA_API_KEY ? { apiKey: env.VIGIA_API_KEY } : {}),
    ...(team && aud ? { verifyAccess: accessVerifier({ team, aud }) } : {}),
    allowedUsers: list(env.VIGIA_ALLOWED_USERS),
  };
}

export const authConfigured = (cfg: CalendarAuthConfig) => Boolean(cfg.apiKey) || Boolean(cfg.verifyAccess);

async function accessIdentity(req: FastifyRequest, verify: AccessVerifier, token: string): Promise<string> {
  try {
    return await verify(token);
  } catch (err) {
    if (err instanceof AccessRejected) throw new ApiError(401, "unauthorized", m().calendar.errors.badSession);
    req.log.error({ reason: (err as Error).message }, "calendar: could not fetch the Access keys");
    throw new ApiError(503, "auth_unavailable", m().calendar.errors.authUnavailable);
  }
}

/**
 * Accepts a bearer key, or a Cloudflare Access JWT verified here. The header alone proves nothing:
 * anyone on the LAN can reach the bind address and write it. See README.md here.
 */
export async function authenticate(req: FastifyRequest, cfg: CalendarAuthConfig): Promise<void> {
  if (!authConfigured(cfg)) {
    throw new ApiError(503, "auth_not_configured", m().calendar.errors.authNotConfigured);
  }

  const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (bearer && cfg.apiKey) {
    if (timingSafeEqual(sha256(bearer), sha256(cfg.apiKey))) return;
    throw new ApiError(401, "unauthorized", m().calendar.errors.badKey);
  }

  const raw = req.headers["cf-access-jwt-assertion"];
  const token = Array.isArray(raw) ? raw[0] : raw;
  if (!cfg.verifyAccess || !token) throw new ApiError(401, "unauthorized", m().calendar.errors.noAuth);
  const email = await accessIdentity(req, cfg.verifyAccess, token);
  if (cfg.allowedUsers.length > 0 && !cfg.allowedUsers.includes(email)) {
    req.log.warn({ email }, "calendar: identity not in VIGIA_ALLOWED_USERS");
    throw new ApiError(403, "forbidden", m().calendar.errors.noAccess);
  }

  // The session cookie travels on its own, so writes must prove they come from this page.
  const site = req.headers["sec-fetch-site"];
  if (req.method !== "GET" && site !== undefined && site !== "same-origin" && site !== "none") {
    throw new ApiError(403, "forbidden", m().calendar.errors.crossOrigin);
  }
}
