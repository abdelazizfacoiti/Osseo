import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { panelPage } from "./page.js";
import { agentAction, confirmationAction, policyAction, readPanelState, setSetting, type ActionResult, type PanelPaths } from "./state.js";

/*
 * The control panel's local web server. It listens on 127.0.0.1 only and every request must carry the panel's
 * secret: the URL `osseo panel` opens has it once (?t=...), which becomes an HttpOnly, SameSite=Strict cookie, and
 * the address bar is left without it. Further rules:
 *
 * - Host must be 127.0.0.1:<port> (a page on another name that resolves here, DNS rebinding, is refused);
 * - changes are POSTs with a JSON body and the X-Osseo-Panel header, which another site cannot send without a
 *   CORS preflight that this server never answers; a foreign Origin is refused;
 * - pages may not be framed (no clickjacking), and scripts run only with this response's nonce.
 *
 * The secret file is unreadable for agents (path policy: run/panel is a credential), `osseo panel` is a blocked
 * shell command for them, and their desktop actions refuse a window titled "Osseo control panel".
 */

export interface PanelServerOptions extends PanelPaths {
  token: string;
  /** Exit after this long without a request (ms). */
  idleMs?: number;
  onIdle?: () => void;
}

const MAX_BODY = 16 * 1024;

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookieToken(request: IncomingMessage, name: string): string | undefined {
  const header = request.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const [, ...rest] = part.trim().split("=");
    if (part.trim().startsWith(`${name}=`)) return rest.join("=");
  }
  return undefined;
}

function send(response: ServerResponse, status: number, body: string, type: string, extra: Record<string, string> = {}): void {
  response.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    ...extra
  });
  response.end(body);
}

const json = (response: ServerResponse, status: number, value: unknown): void => send(response, status, JSON.stringify(value), "application/json; charset=utf-8");

async function readBody(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

const LOCKED_PAGE = `<!doctype html><meta charset="utf-8"><title>Osseo control panel</title><body style="font:15px system-ui;margin:3rem;color:#333">
<h1 style="font-size:1.2rem">This panel is locked</h1><p>Open it from a terminal with <code>osseo panel</code>.</p></body>`;

export function createPanelServer(options: PanelServerOptions): { server: Server; listen: (port?: number) => Promise<number> } {
  let port = 0;
  let lastRequest = Date.now();
  const idleMs = options.idleMs ?? 30 * 60_000;
  const idleTimer = setInterval(() => {
    if (Date.now() - lastRequest > idleMs) options.onIdle?.();
  }, 30_000);
  idleTimer.unref();

  const server = createServer((request, response) => {
    void (async () => {
      lastRequest = Date.now();
      const host = request.headers.host ?? "";
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(response, 421, "Wrong host", "text/plain");
      const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);

      // First visit: trade the secret in the address for a cookie and drop it from the address.
      if (request.method === "GET" && url.pathname === "/" && url.searchParams.has("t")) {
        const given = url.searchParams.get("t") ?? "";
        if (!same(given, options.token)) return send(response, 403, LOCKED_PAGE, "text/html; charset=utf-8");
        return send(response, 303, "", "text/plain", { location: "/", "set-cookie": `osseo_panel_${port}=${options.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400` });
      }
      const cookie = `osseo_panel_${port}`;
      const token = cookieToken(request, cookie);
      const authed = token !== undefined && same(token, options.token);
      if (request.method === "GET" && url.pathname === "/") {
        if (!authed) return send(response, 403, LOCKED_PAGE, "text/html; charset=utf-8");
        const nonce = randomBytes(16).toString("base64");
        return send(response, 200, panelPage(nonce), "text/html; charset=utf-8", {
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
        });
      }
      if (!url.pathname.startsWith("/api/")) return send(response, 404, "Not found", "text/plain");
      if (!authed) return json(response, 401, { ok: false, error: "locked" });

      if (request.method === "GET" && url.pathname === "/api/state") return json(response, 200, await readPanelState(options));
      if (request.method !== "POST") return json(response, 405, { ok: false, error: "method" });
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return json(response, 403, { ok: false, error: "origin" });
      if (request.headers["x-osseo-panel"] !== "1" || !(request.headers["content-type"] ?? "").startsWith("application/json")) return json(response, 403, { ok: false, error: "header" });
      const body = await readBody(request);
      if (body === undefined) return json(response, 400, { ok: false, error: "body" });
      let result: ActionResult;
      if (url.pathname === "/api/setting") result = await setSetting(options, body.key, body.value, body.reset);
      else if (url.pathname === "/api/agent") result = await agentAction(options, body);
      else if (url.pathname === "/api/confirmation") result = await confirmationAction(options, body);
      else if (url.pathname === "/api/policy") result = await policyAction(options, body);
      else return json(response, 404, { ok: false, error: "unknown" });
      return json(response, result.ok ? 200 : 400, result);
    })().catch(() => { if (!response.headersSent) json(response, 500, { ok: false, error: "internal" }); });
  });
  server.on("close", () => clearInterval(idleTimer));
  return {
    server,
    listen: (wanted = 0) => new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(wanted, "127.0.0.1", () => {
        port = (server.address() as AddressInfo).port;
        resolve(port);
      });
    })
  };
}
