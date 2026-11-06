import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { sha256 } from "../auth.js";
import { type Ctx, principal, requireAuth } from "../context.js";
import { ApiError, notFound } from "../errors.js";
import { newId, randomToken } from "../ids.js";
import type { Device, Schemas } from "../protocol.js";

const PAIR_WINDOW_MS = 60_000;
const PAIR_MAX_ATTEMPTS = 10;

interface DeviceRow {
  device_id: string;
  name: string;
  platform: string;
  app_version: string | null;
  voip_token: string | null;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

const APNS_TOKEN = { type: "string", minLength: 1, maxLength: 200, pattern: "^[0-9a-fA-F]+$" } as const;
const APNS_ENV = { type: "string", enum: ["sandbox", "production"] } as const;

export function deviceFromRow(r: DeviceRow): Device {
  return {
    device_id: r.device_id,
    name: r.name,
    platform: r.platform as Device["platform"],
    ...(r.app_version ? { app_version: r.app_version } : {}),
    created_at: r.created_at,
    ...(r.last_seen_at ? { last_seen_at: r.last_seen_at } : {}),
    ...(r.revoked_at ? { revoked_at: r.revoked_at } : {}),
    // Whether a call can ring this phone (PushKit).
    has_push_token: r.voip_token !== null,
  };
}

export function pairingRoutes(app: FastifyInstance, ctx: Ctx): void {
  const { db } = ctx;
  const attempts = new Map<string, number[]>();

  /**
   * A push token belongs to one app install, which holds one pairing: the latest device to claim
   * it wins. An older row would get pushes signed with a secret the phone no longer has.
   */
  const claimTokens = (deviceId: string, tokens: { apns?: string; voip?: string }) => {
    if (tokens.apns) db.prepare("UPDATE devices SET apns_token = NULL WHERE apns_token = ? AND device_id <> ?").run(tokens.apns, deviceId);
    if (tokens.voip) db.prepare("UPDATE devices SET voip_token = NULL WHERE voip_token = ? AND device_id <> ?").run(tokens.voip, deviceId);
  };

  const revoke = (deviceId: string) => {
    db.prepare(`UPDATE devices SET revoked_at = COALESCE(revoked_at, ?), apns_token = NULL, voip_token = NULL
         WHERE device_id = ?`).run(
      Date.now(),
      deviceId,
    );
    ctx.hub.disconnectDevice(deviceId);
  };

  app.post<{ Body: { ttl_s?: number } | undefined }>(
    "/v1/pairing-tokens",
    {
      preHandler: requireAuth(ctx, "agent"),
      schema: {
        body: {
          type: ["object", "null"],
          additionalProperties: false,
          properties: { ttl_s: { type: "integer", minimum: 30, maximum: 600 } },
        },
      },
    },
    async (req, reply) => {
      const ttl = req.body?.ttl_s ?? 600;
      const token = randomToken("pt");
      const now = Date.now();
      const expiresAt = now + ttl * 1000;
      db.prepare("DELETE FROM pairing_tokens WHERE expires_at < ?").run(now - 86_400_000);
      db.prepare("INSERT INTO pairing_tokens (token_hash, expires_at, created_at) VALUES (?, ?, ?)").run(
        sha256(token).toString("hex"),
        expiresAt,
        now,
      );
      const qr = { v: 1, relay_url: ctx.cfg.publicUrl, pairing_token: token };
      const body: Schemas["PairingToken"] = {
        pairing_token: token,
        expires_at: expiresAt,
        qr_payload: JSON.stringify(qr),
      };
      return reply.code(201).send(body);
    },
  );

  app.post<{ Body: Schemas["PairRequest"] }>(
    "/v1/pair",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["pairing_token", "device_name", "platform"],
          properties: {
            pairing_token: { type: "string", maxLength: 128 },
            device_name: { type: "string", minLength: 1, maxLength: 64 },
            platform: { type: "string", enum: ["ios"] },
            app_version: { type: "string", maxLength: 32 },
            apns_token: APNS_TOKEN,
            voip_token: APNS_TOKEN,
            apns_env: APNS_ENV,
          },
        },
      },
    },
    async (req, reply) => {
      const now = Date.now();
      const recent = (attempts.get(req.ip) ?? []).filter((t) => t > now - PAIR_WINDOW_MS);
      if (recent.length >= PAIR_MAX_ATTEMPTS) throw new ApiError(429, "rate_limited", "Too many pairing attempts");
      recent.push(now);
      attempts.set(req.ip, recent);

      const b = req.body;
      // Atomically consume the token.
      const res = db
        .prepare("UPDATE pairing_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
        .run(now, sha256(b.pairing_token).toString("hex"), now);
      if (res.changes !== 1) throw new ApiError(401, "invalid_pairing_token", "Pairing token is invalid, expired or already used");

      const deviceId = newId("dev");
      const pushSecret = randomBytes(32).toString("base64url");
      const apns = b.apns_token?.toLowerCase();
      const voip = b.voip_token?.toLowerCase();
      db.prepare(
        `INSERT INTO devices (device_id, name, platform, app_version, push_secret, apns_token, voip_token, apns_env,
                              created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        deviceId,
        b.device_name,
        b.platform,
        b.app_version ?? null,
        pushSecret,
        apns ?? null,
        voip ?? null,
        b.apns_env ?? "production",
        now,
        now,
      );
      claimTokens(deviceId, { apns, voip });

      const body: Schemas["PairResponse"] = {
        device_id: deviceId,
        device_jwt: await ctx.auth.issueDeviceJwt(deviceId),
        push_secret: pushSecret,
        relay_id: ctx.relayId,
        agent_name: ctx.cfg.agentName,
      };
      req.log.info({ device: deviceId, name: b.device_name, platform: b.platform }, "device paired");
      return reply.code(201).send(body);
    },
  );

  app.post<{ Body: Schemas["ApnsTokens"] }>(
    "/v1/device/apns",
    {
      preHandler: requireAuth(ctx, "device"),
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["apns_env"],
          properties: { apns_token: APNS_TOKEN, voip_token: APNS_TOKEN, apns_env: APNS_ENV },
        },
      },
    },
    async (req, reply) => {
      const p = principal(req);
      if (p.kind !== "device") throw new Error("unreachable");
      const b = req.body;
      if (b.apns_token === undefined && b.voip_token === undefined) {
        throw new ApiError(400, "invalid_request", "Send apns_token, voip_token or both");
      }
      const apns = b.apns_token?.toLowerCase();
      const voip = b.voip_token?.toLowerCase();
      db.prepare(
        `UPDATE devices SET apns_token = COALESCE(?, apns_token), voip_token = COALESCE(?, voip_token), apns_env = ?
         WHERE device_id = ?`,
      ).run(apns ?? null, voip ?? null, b.apns_env, p.deviceId);
      claimTokens(p.deviceId, { apns, voip });
      return reply.code(204).send();
    },
  );

  app.delete("/v1/device", { preHandler: requireAuth(ctx, "device") }, async (req, reply) => {
    const p = principal(req);
    if (p.kind !== "device") throw new Error("unreachable");
    revoke(p.deviceId);
    req.log.info({ device: p.deviceId }, "device unpaired itself");
    return reply.code(204).send();
  });

  app.get<{ Querystring: { include_revoked?: boolean } }>(
    "/v1/devices",
    {
      preHandler: requireAuth(ctx, "agent"),
      schema: { querystring: { type: "object", properties: { include_revoked: { type: "boolean" } } } },
    },
    async (req) => {
      const rows = db
        .prepare(
          `SELECT * FROM devices ${req.query.include_revoked ? "" : "WHERE revoked_at IS NULL"} ORDER BY created_at`,
        )
        .all() as unknown as DeviceRow[];
      return { devices: rows.map(deviceFromRow) };
    },
  );

  app.delete<{ Params: { device_id: string } }>(
    "/v1/devices/:device_id",
    { preHandler: requireAuth(ctx, "agent") },
    async (req, reply) => {
      const row = db.prepare("SELECT revoked_at FROM devices WHERE device_id = ?").get(req.params.device_id);
      if (!row) throw notFound("Device");
      revoke(req.params.device_id);
      req.log.info({ device: req.params.device_id }, "device revoked");
      return reply.code(204).send();
    },
  );
}
