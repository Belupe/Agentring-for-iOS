import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { extname, join } from "node:path";
import type { FastifyInstance } from "fastify";
import { language } from "../i18n/index.js";
import { CALENDAR_TZ } from "./tz.js";

const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  // 'unsafe-inline' only for styles: WebKit's date and time pickers inject a <style> into their shadow root.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Public by design: the files hold no data, every API call behind them is authenticated. */
export async function webRoutes(app: FastifyInstance) {
  const send = async (file: string, reply: import("fastify").FastifyReply) => {
    const type = TYPES[extname(file)];
    if (!type || !/^[a-z0-9-]+\.[a-z]+$/.test(file)) return reply.code(404).send();
    try {
      const raw = await readFile(join(WEB_DIR, file));
      // The page picks its dictionary from <html lang>, so the server's LANGUAGE reaches the browser.
      const body = file === "index.html" ? raw.toString("utf8").replace(/<html lang="[a-z]+">/, `<html lang="${language()}" data-tz="${CALENDAR_TZ}">`) : raw;
      return reply
        .header("content-type", type)
        .header("cache-control", "no-cache")
        .header("content-security-policy", CSP)
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .send(body);
    } catch {
      return reply.code(404).send();
    }
  };

  app.get("/", async (_req, reply) => reply.redirect("/calendario/"));
  app.get("/calendario", async (_req, reply) => reply.redirect("/calendario/"));
  app.get("/calendario/", async (_req, reply) => send("index.html", reply));
  app.get<{ Params: { file: string } }>("/calendario/:file", async (req, reply) => send(req.params.file, reply));
}
