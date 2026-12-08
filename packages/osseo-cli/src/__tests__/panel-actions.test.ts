import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildArgs, panelActions } from "../panel/actions.js";
import { createPanelServer } from "../panel/server.js";
import { acceptsValue, findSetting } from "../panel/settings.js";

const TOKEN = "test-token-abcdefghijklmnop";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function home(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "osseo-actions-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

describe("panel actions", () => {
  it("builds arguments only from offered or well-formed values", async () => {
    const actions = await panelActions(home(), "linux");
    const find = (id: string) => actions.find((action) => action.id === id)!;
    expect(buildArgs(find("connect"), { client: "cursor" })).toEqual({ args: ["integrations", "cursor", "add", "--apply"] });
    expect(buildArgs(find("connect"), { client: "--apply" })).toHaveProperty("error");
    expect(buildArgs(find("connect"), {})).toHaveProperty("error");
    expect(buildArgs(find("replay-open"), { id: "--out=/etc/x" })).toHaveProperty("error");
    expect(buildArgs(find("journal-save"), { name: "../../x" })).toHaveProperty("error");
    // A workflow that does not exist cannot be named.
    expect(buildArgs(find("workflow-delete"), { name: "anything" })).toHaveProperty("error");
    expect(new Set(actions.map((action) => action.id)).size).toBe(actions.length);
    expect((await panelActions(home(), "win32")).some((action) => action.id === "deps")).toBe(false);
  });

  it("runs only a listed action, with the server's arguments, behind the same lock as settings", async () => {
    const agentHome = home();
    const configFile = path.join(agentHome, "config.json");
    writeFileSync(configFile, "{\"schemaVersion\":1}");
    const ran: string[][] = [];
    const { server, listen } = createPanelServer({ agentHome, configFile, failureLog: path.join(agentHome, "f.jsonl"), token: TOKEN, run: async (args) => { ran.push(args); return { ok: true, output: "fine" }; } });
    const port = await listen(0);
    cleanups.push(() => server.close());
    const call = (method: string, route: string, headers: Record<string, string>, body?: unknown) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: route, method, headers: { host: `127.0.0.1:${port}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers } }, (response) => {
        let text = "";
        response.on("data", (chunk) => { text += String(chunk); });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }));
      });
      req.on("error", reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });
    const locked = { cookie: `osseo_panel_${port}=${TOKEN}`, "x-osseo-panel": "1" };
    expect((await call("POST", "/api/run", {}, { id: "version" })).status).toBe(401);
    expect((await call("POST", "/api/run", { cookie: locked.cookie }, { id: "version" })).status).toBe(403);
    expect((await call("POST", "/api/run", locked, { id: "rm -rf", values: {} })).status).toBe(404);
    expect((await call("POST", "/api/run", locked, { id: "version", values: { extra: "--x" } })).status).toBe(200);
    expect(ran).toEqual([["version"]]);
    expect((await call("GET", "/api/audit.csv?since=7d", {})).status).toBe(401);
    const csv = await call("GET", "/api/audit.csv?since=7d", locked);
    expect(csv.status).toBe(200);
    expect(csv.body.startsWith("timestamp,")).toBe(true);
  });

  it("accepts a list of blocked apps and refuses an unusable one", () => {
    const blocked = findSetting("blockedApps")!;
    expect(acceptsValue(blocked, ["Signal", "KeePassXC"])).toBe(true);
    expect(acceptsValue(blocked, ["x"])).toBe(false);
    expect(acceptsValue(blocked, "Signal")).toBe(false);
  });
});
