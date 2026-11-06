import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { createRemoteJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accessVerifier } from "../src/calendar/access.js";
import type { CalendarAuthConfig } from "../src/calendar/auth.js";
import { loadAuthConfig } from "../src/calendar/auth.js";
import { mountCalendar } from "../src/calendar/index.js";

const TEAM = "ejemplo";
const AUD = "calendar-aud";
const ISS = `https://${TEAM}.cloudflareaccess.com`;
const URL_BLOCKS = "/v1/calendar/blocks";

type Pair = Awaited<ReturnType<typeof generateKeyPair>>;

let current: Pair;
let stranger: Pair;
let published: JWK[] = [];
let certs: Server;
let keys: ReturnType<typeof createRemoteJWKSet>;
let dir: string;
let app: FastifyInstance;

async function publicJwk(pair: Pair, kid: string): Promise<JWK> {
  return { ...(await exportJWK(pair.publicKey)), kid, alg: "RS256", use: "sig" };
}

function sign(claims: Record<string, unknown> = {}, opts: { pair?: Pair; kid?: string; aud?: string; iss?: string; exp?: string; noExp?: boolean } = {}) {
  const jwt = new SignJWT({ email: "Admin@Example.com", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: opts.kid ?? "k1" })
    .setIssuedAt()
    .setIssuer(opts.iss ?? ISS)
    .setAudience([opts.aud ?? AUD]);
  if (!opts.noExp) jwt.setExpirationTime(opts.exp ?? "5m");
  return jwt.sign((opts.pair ?? current).privateKey);
}

async function start(allowedUsers: string[] = []) {
  const auth: CalendarAuthConfig = { verifyAccess: accessVerifier({ team: TEAM, aud: AUD }, keys), allowedUsers };
  app = Fastify();
  mountCalendar(app, { dataDir: dir }, auth);
  await app.ready();
}

const get = (token: string) => app.inject({ url: URL_BLOCKS, headers: { "cf-access-jwt-assertion": token } });

beforeAll(async () => {
  current = await generateKeyPair("RS256");
  stranger = await generateKeyPair("RS256");
  published = [await publicJwk(current, "k1")];
  certs = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: published }));
  });
  await new Promise<void>((resolve) => certs.listen(0, "127.0.0.1", resolve));
  const { port } = certs.address() as AddressInfo;
  keys = createRemoteJWKSet(new URL(`http://127.0.0.1:${port}/`), { cooldownDuration: 0 });
});

afterAll(async () => {
  await new Promise((resolve) => certs.close(resolve));
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vigia-access-"));
});

afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Cloudflare Access", () => {
  it("accepts a valid token", async () => {
    await start();
    expect((await get(await sign())).statusCode).toBe(200);
  });

  it("refuses the request with no token", async () => {
    await start();
    expect((await app.inject({ url: URL_BLOCKS })).statusCode).toBe(401);
  });

  it.each([
    ["wrong audience", { aud: "otra-app" }],
    ["wrong issuer", { iss: "https://otro.cloudflareaccess.com" }],
    ["expired", { exp: "-1m" }],
    ["no expiry", { noExp: true }],
  ])("refuses a token with %s", async (_name, opts) => {
    await start();
    expect((await get(await sign({}, opts))).statusCode).toBe(401);
  });

  it("refuses a known kid signed by another key", async () => {
    await start();
    expect((await get(await sign({}, { pair: stranger }))).statusCode).toBe(401);
  });

  it("refuses an unsigned token", async () => {
    await start();
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const token = `${b64({ alg: "none", kid: "k1" })}.${b64({ email: "x@example.com", aud: AUD, iss: ISS, exp: 9999999999 })}.`;
    expect((await get(token)).statusCode).toBe(401);
  });

  it("refuses HS256, which would let the public key act as a shared secret", async () => {
    await start();
    const secret = new TextEncoder().encode(JSON.stringify(published[0]));
    const token = await new SignJWT({ email: "x@example.com" })
      .setProtectedHeader({ alg: "HS256", kid: "k1" })
      .setIssuer(ISS)
      .setAudience(AUD)
      .setExpirationTime("5m")
      .sign(secret);
    expect((await get(token)).statusCode).toBe(401);
  });

  it("refuses a service token, which has no email", async () => {
    await start();
    expect((await get(await sign({ email: undefined }))).statusCode).toBe(401);
  });

  it("does not take identity headers without a token", async () => {
    await start();
    const headers = { "remote-user": "admin", "cf-access-authenticated-user-email": "admin@example.com" };
    expect((await app.inject({ url: URL_BLOCKS, headers })).statusCode).toBe(401);
  });

  it("refetches the keys on an unknown kid", async () => {
    await start();
    expect((await get(await sign())).statusCode).toBe(200);
    const next = await generateKeyPair("RS256");
    published = [...published, await publicJwk(next, "k2")];
    expect((await get(await sign({}, { pair: next, kid: "k2" }))).statusCode).toBe(200);
  });

  it("restricts to the allowed list, ignoring case", async () => {
    await start(["admin@example.com"]);
    expect((await get(await sign())).statusCode).toBe(200);
    expect((await get(await sign({ email: "marian@example.com" }))).statusCode).toBe(403);
  });

  it("rejects cross-site writes, since the session cookie travels on its own", async () => {
    await start();
    const res = await app.inject({
      method: "POST",
      url: URL_BLOCKS,
      headers: { "cf-access-jwt-assertion": await sign(), "sec-fetch-site": "cross-site" },
      payload: {},
    });
    expect(res.statusCode).toBe(403);
  });

  it("answers 503, not 401, when the keys can't be fetched", async () => {
    app = Fastify();
    const verifyAccess = accessVerifier({ team: TEAM, aud: AUD }, async () => {
      throw new TypeError("fetch failed");
    });
    mountCalendar(app, { dataDir: dir }, { verifyAccess, allowedUsers: [] });
    await app.ready();
    expect((await get(await sign())).statusCode).toBe(503);
  });

  it("stays off unless both team and aud are set", async () => {
    await start();
    expect(loadAuthConfig({ VIGIA_ACCESS_TEAM: TEAM }).verifyAccess).toBeUndefined();
    expect(loadAuthConfig({ VIGIA_ACCESS_AUD: AUD }).verifyAccess).toBeUndefined();
    expect(loadAuthConfig({ VIGIA_ACCESS_TEAM: TEAM, VIGIA_ACCESS_AUD: AUD }).verifyAccess).toBeDefined();
  });
});
