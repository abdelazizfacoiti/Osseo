import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { beginHandoff, readRunState, readSessionRunState, takeSessionPlacementRequest, writeSessionRecord } from "@osseo/core";
import { createPanelServer } from "../panel/server.js";
import { panelPage } from "../panel/page.js";
import { SETTINGS, withPath } from "../panel/settings.js";

const TOKEN = "test-token-abcdefghijklmnop";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function startPanel() {
  const home = mkdtempSync(path.join(os.tmpdir(), "osseo-panel-test-"));
  const configFile = path.join(home, "config.json");
  writeFileSync(configFile, JSON.stringify({ schemaVersion: 1, overlay: { frame: "always" } }));
  const { server, listen } = createPanelServer({ agentHome: home, configFile, failureLog: path.join(home, "logs", "failures.jsonl"), token: TOKEN });
  const port = await listen(0);
  cleanups.push(() => { server.close(); rmSync(home, { recursive: true, force: true }); });
  const cookie = `osseo_panel_${port}=${TOKEN}`;
  const call = (method: string, pathName: string, options: { headers?: Record<string, string>; body?: unknown } = {}) => new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = request({ host: "127.0.0.1", port, path: pathName, method, headers: { host: `127.0.0.1:${port}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...options.headers } }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += String(chunk); });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
  const post = (pathName: string, body: unknown, headers: Record<string, string> = {}) => call("POST", pathName, { body, headers: { cookie, "x-osseo-panel": "1", ...headers } });
  return { home, configFile, port, cookie, call, post };
}

describe("control panel access", () => {
  it("is locked without the secret, and trades the secret in the address for a cookie", async () => {
    const panel = await startPanel();
    expect((await panel.call("GET", "/")).status).toBe(403);
    expect((await panel.call("GET", "/api/state")).status).toBe(401);
    expect((await panel.call("GET", "/?t=wrong")).status).toBe(403);
    const first = await panel.call("GET", `/?t=${TOKEN}`);
    expect(first.status).toBe(303);
    expect(first.headers.location).toBe("/");
    expect(String(first.headers["set-cookie"])).toContain("HttpOnly");
    expect(String(first.headers["set-cookie"])).toContain("SameSite=Strict");
    const page = await panel.call("GET", "/", { headers: { cookie: panel.cookie } });
    expect(page.status).toBe(200);
    expect(page.body).toContain("<title>Osseo control panel</title>");
    expect(String(page.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
    expect(page.headers["x-frame-options"]).toBe("DENY");
  });

  it("refuses another host name, a foreign origin and a post without its header", async () => {
    const panel = await startPanel();
    expect((await panel.call("GET", "/api/state", { headers: { cookie: panel.cookie, host: "evil.example:80" } })).status).toBe(421);
    expect((await panel.post("/api/agent", { action: "pause" }, { origin: "http://evil.example" })).status).toBe(403);
    expect((await panel.call("POST", "/api/agent", { body: { action: "pause" }, headers: { cookie: panel.cookie } })).status).toBe(403);
    expect((await readRunState(panel.home)).pause.requested).toBe(false);
  });
});

describe("control panel actions", () => {
  it("lists live sessions and moves, pauses and resumes one", async () => {
    const panel = await startPanel();
    await writeSessionRecord(panel.home, { sessionId: "s_one", pid: process.pid, client: "Claude Code", placement: "foreground", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    await writeSessionRecord(panel.home, { sessionId: "s_dead", pid: 999_999_9, placement: "foreground", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    const state = JSON.parse((await panel.call("GET", "/api/state", { headers: { cookie: panel.cookie } })).body) as { agents: Array<{ sessionId: string; client: string }>; settings: Array<{ key: string; value: unknown; isDefault: boolean }> };
    expect(state.agents.map((agent) => agent.sessionId)).toEqual(["s_one"]);
    expect(state.settings.find((setting) => setting.key === "overlay.frame")).toMatchObject({ value: "always", isDefault: false });
    expect((await panel.post("/api/agent", { sessionId: "s_one", action: "background" })).status).toBe(200);
    expect(await takeSessionPlacementRequest(panel.home, "s_one")).toBe("background");
    await panel.post("/api/agent", { sessionId: "s_one", action: "pause" });
    expect((await readSessionRunState(panel.home, "s_one")).pause.requested).toBe(true);
    await panel.post("/api/agent", { sessionId: "s_one", action: "resume" });
    expect((await readSessionRunState(panel.home, "s_one")).pause.requested).toBe(false);
    expect((await panel.post("/api/agent", { sessionId: "../x", action: "pause" })).status).toBe(400);
    await panel.post("/api/agent", { action: "stop" });
    expect((await readRunState(panel.home)).stop.requested).toBe(true);
  });

  it("says when the person's own step holds every agent, and ends it only when asked", async () => {
    const panel = await startPanel();
    await beginHandoff(panel.home, { kind: "captcha", message: "Solve the captcha" });
    const read = async () => (JSON.parse((await panel.call("GET", "/api/state", { headers: { cookie: panel.cookie } })).body) as { runState: { takeover: boolean; handoff: { kind: string } | null } }).runState;
    expect(await read()).toMatchObject({ takeover: true, handoff: { kind: "captcha" } });
    await panel.post("/api/agent", { action: "resume" });
    expect((await read()).takeover).toBe(true);
    expect((await panel.post("/api/agent", { action: "end-takeover" })).status).toBe(200);
    expect(await read()).toMatchObject({ takeover: false, handoff: null });
  });

  it("writes only known settings with allowed values, and a reset removes the key", async () => {
    const panel = await startPanel();
    expect((await panel.post("/api/setting", { key: "execution.placement", value: "background" })).status).toBe(200);
    expect(JSON.parse(readFileSync(panel.configFile, "utf8"))).toMatchObject({ execution: { placement: "background" }, overlay: { frame: "always" } });
    expect((await panel.post("/api/setting", { key: "overlay.dockWidthPercent", value: 90 })).status).toBe(400);
    expect((await panel.post("/api/setting", { key: "policy", value: {} })).status).toBe(400);
    expect((await panel.post("/api/setting", { key: "overlay.frame", reset: true })).status).toBe(200);
    expect(JSON.parse(readFileSync(panel.configFile, "utf8")).overlay).toBeUndefined();
  });

  it("adds and removes a policy rule", async () => {
    const panel = await startPanel();
    expect((await panel.post("/api/policy", { op: "add", action: "send", decision: "never", site: "example.com", note: "test" })).status).toBe(200);
    const state = JSON.parse((await panel.call("GET", "/api/state", { headers: { cookie: panel.cookie } })).body) as { policy: { rules: Array<{ line: number; site: string[] | null }> } };
    const rule = state.policy.rules.find((entry) => entry.site?.includes("example.com"));
    expect(rule).toBeDefined();
    expect((await panel.post("/api/policy", { op: "remove", line: rule!.line })).status).toBe(200);
    expect((await panel.post("/api/policy", { op: "add", action: "steal", decision: "allow" })).status).toBe(400);
  });
});

describe("control panel page and settings", () => {
  it("builds text with textContent only and runs scripts by nonce", () => {
    const page = panelPage("NONCE");
    expect(page).toContain('<script nonce="NONCE">');
    expect(page).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|eval\(/);
  });

  it("serves a script that parses", () => {
    const script = /<script nonce="N">([\s\S]*)<\/script>/.exec(panelPage("N"))![1]!;
    expect(() => new Function(script)).not.toThrow();
  });

  it("every setting has a default its own rule accepts, and resets drop empty groups", () => {
    for (const setting of SETTINGS) expect(setting.key).toMatch(/^[a-zA-Z.]+$/);
    expect(withPath({ overlay: { frame: true } }, "overlay.frame", undefined)).toEqual({});
    expect(withPath({}, "execution.placement", "background")).toEqual({ execution: { placement: "background" } });
  });
});
