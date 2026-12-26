// The HTTP side of the authority (#48): sign-in endpoints that set the
// HttpOnly login cookie, the WebSocket upgrade that binds a connection to the
// signed-in account, and (for local trials) the built game's static files.
//
// Every state-changing request and every WebSocket upgrade must come from an
// allowed Origin. A WebSocket is accepted only with a valid login cookie, and
// from then on it can only ever drive that account's own rig.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { Persistence } from "../index.ts";
import { AccountError } from "../auth/accounts.ts";
import { clearedLoginCookie, loginCookie, originAllowed, readLoginCookie } from "../auth/http.ts";
import type { ServerConfig } from "../config.ts";
import type { NetConfig } from "./config.ts";
import type { AuthorityHost } from "./host.ts";

/** Largest request body the sign-in endpoints read. */
const MAX_BODY = 4096;
/** Largest WebSocket frame a client may send; the protocol's own limit is lower. */
const MAX_FRAME = 4096;

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".wasm": "application/wasm",
};

export interface GatewayDeps {
  readonly persistence: Persistence;
  readonly host: AuthorityHost;
  readonly net: NetConfig;
  readonly config: ServerConfig;
}

/** The account key the engine seats a connection under. */
export const seatKey = (accountId: number): string => `a${accountId}`;

export function createGameServer(deps: GatewayDeps): Server {
  const { persistence, host, net, config } = deps;
  const accounts = persistence.accounts;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: { threshold: 512 } });

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: "server-error" });
      else res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/api/")) return api(req, res, url.pathname);
    // for the machine's own monitor (#74): the web server in front passes on /api/ and /ws only
    if (req.method === "GET" && url.pathname === "/healthz") {
      const h = host.health();
      return json(res, h.ok ? 200 : 503, { ...h, rssBytes: process.memoryUsage().rss, cpuMs: Math.round(Object.values(process.cpuUsage()).reduce((a, b) => a + b) / 1000) });
    }
    if (net.staticDir && (req.method === "GET" || req.method === "HEAD")) return serveStatic(req, res, net.staticDir, url.pathname);
    json(res, 404, { error: "not-found" });
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (req.method === "GET" && path === "/api/me") {
      const token = readLoginCookie(req.headers.cookie);
      const r = accounts.resume(token);
      if (!r) return json(res, 401, { error: "unauthenticated" });
      // only the caller's own account: a name, a role and the trucker's funds
      return json(res, 200, { name: r.careers.name, role: r.careers.role, funds: r.careers.trucker.funds });
    }
    if (req.method !== "POST") return json(res, 405, { error: "method-not-allowed" });
    if (!originAllowed(req.headers.origin, net.origins)) return json(res, 403, { error: "origin-not-allowed" });
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return json(res, 415, { error: "json-only" });
    let body: Record<string, unknown>;
    try {
      body = await readJson(req);
    } catch {
      return json(res, 400, { error: "bad-request" });
    }
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
    try {
      if (path === "/api/register") {
        const s = await accounts.register({ invite: str("invite"), name: str("name"), password: str("password") });
        return signedIn(res, s.token, s.expiresAt, 201);
      }
      if (path === "/api/signin") {
        const s = await accounts.signIn({ name: str("name"), password: str("password") });
        return signedIn(res, s.token, s.expiresAt, 200);
      }
      if (path === "/api/signout") {
        const token = readLoginCookie(req.headers.cookie);
        const id = accounts.accountForToken(token);
        accounts.signOut(token);
        if (id !== null && token) host.kick(seatKey(id), "signed-out", token);
        res.setHeader("Set-Cookie", clearedLoginCookie());
        return json(res, 200, { ok: true });
      }
    } catch (err) {
      if (err instanceof AccountError) {
        const status = err.code === "locked-out" ? 429 : err.code === "invalid-credentials" ? 401 : err.code === "name-taken" ? 409 : 400;
        return json(res, status, { error: err.code, message: err.message });
      }
      throw err;
    }
    json(res, 404, { error: "not-found" });
  }

  function signedIn(res: ServerResponse, token: string, expiresAt: number, status: number): void {
    const maxAge = Math.min(config.loginSessionTtlSeconds, Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)));
    res.setHeader("Set-Cookie", loginCookie(token, maxAge || config.loginSessionTtlSeconds));
    json(res, status, { ok: true });
  }

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const refuse = (status: number, text: string) => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (url.pathname !== "/ws") return refuse(404, "Not Found");
    if (!originAllowed(req.headers.origin, net.origins)) return refuse(403, "Forbidden");
    const token = readLoginCookie(req.headers.cookie);
    const r = accounts.resume(token);
    if (!r || !token) return refuse(401, "Unauthorized");
    const key = seatKey(r.accountId);
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c = r.careers;
      host.admit(ws, key, token, {
        name: c.name,
        money: c.trucker.funds,
        station: c.trucker.station ?? undefined,
        underworld: c.trucker.underworldReputation,
        officer: { rank: c.officer.rank, reputation: c.officer.professionalReputation, funds: c.officer.funds, work: persistence.careers.work(r.accountId) },
        // an officer whose shift the careers still record rejoins on duty at Police HQ (#60)
        duty: c.role === "officer" ? c.officer.issuedVehicle : null,
      });
    });
  });

  server.on("close", () => wss.close());
  return server;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new Error("too large");
    chunks.push(c as Buffer);
  }
  const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
  return v as Record<string, unknown>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(body));
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, dir: string, pathname: string): Promise<void> {
  const root = resolve(dir);
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return json(res, 400, { error: "bad-request" });
  }
  if (rel.includes("\0") || rel.split("/").some((p) => p.startsWith("."))) return json(res, 404, { error: "not-found" });
  let file = normalize(join(root, rel));
  if (file !== root && !file.startsWith(root + sep)) return json(res, 404, { error: "not-found" });
  try {
    if ((await stat(file)).isDirectory()) file = join(file, "index.html");
    const data = await readFile(file);
    res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "X-Content-Type-Options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : data);
  } catch {
    json(res, 404, { error: "not-found" });
  }
}
