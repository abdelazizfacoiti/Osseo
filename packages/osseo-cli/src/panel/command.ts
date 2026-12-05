import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { cliRunner } from "./actions.js";
import { createPanelServer } from "./server.js";
import type { PanelPaths } from "./state.js";

/*
 * `osseo panel [open] | status | stop`: the control panel in the person's own browser.
 *
 * `open` (the default) starts the panel server in the background if it is not running and opens the person's default
 * browser on it. The secret goes only into that browser's address (never printed), and lives in
 * run/panel/token.json, which agents cannot read. `serve` is the server process itself.
 */

type Output = { ok: boolean; command: string; data?: unknown; error?: string };
interface PanelRecord { pid: number; port: number; token: string; startedAt: string }

export interface PanelDeps {
  /** Opens a url in the person's default browser. */
  openBrowser?: (url: string) => boolean;
  /** Starts `osseo panel serve` detached. */
  spawnServe?: () => void;
}

const recordPath = (agentHome: string): string => path.join(agentHome, "run", "panel", "token.json");

async function readRecord(agentHome: string): Promise<PanelRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(recordPath(agentHome), "utf8")) as PanelRecord;
    return typeof value.port === "number" && typeof value.token === "string" && typeof value.pid === "number" ? value : undefined;
  } catch { return undefined; }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The running panel answers its own state request with this token. */
function answers(record: PanelRecord): Promise<boolean> {
  return new Promise((resolve) => {
    const call = request({ host: "127.0.0.1", port: record.port, path: "/api/state", headers: { cookie: `osseo_panel_${record.port}=${record.token}` }, timeout: 1500 }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    call.on("error", () => resolve(false));
    call.on("timeout", () => { call.destroy(); resolve(false); });
    call.end();
  });
}

async function running(agentHome: string): Promise<PanelRecord | undefined> {
  const record = await readRecord(agentHome);
  if (record === undefined || !alive(record.pid)) return undefined;
  return await answers(record) ? record : undefined;
}

function defaultOpenBrowser(url: string): boolean {
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch { return false; }
}

export async function panelCommand(args: string[], paths: PanelPaths & { cliEntry: string }, deps: PanelDeps = {}): Promise<Output> {
  const sub = args.find((arg) => !arg.startsWith("-")) ?? "open";
  const { agentHome } = paths;

  if (sub === "serve") {
    const token = randomBytes(24).toString("base64url");
    let shutting = false;
    const shutdown = async (): Promise<void> => {
      if (shutting) return;
      shutting = true;
      const record = await readRecord(agentHome);
      if (record?.pid === process.pid) await rm(recordPath(agentHome), { force: true });
      process.exit(0);
    };
    const { listen } = createPanelServer({ ...paths, token, run: cliRunner(paths.cliEntry, agentHome, paths.configFile), onIdle: () => { void shutdown(); } });
    const port = await listen(0);
    await mkdir(path.dirname(recordPath(agentHome)), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(recordPath(agentHome)), 0o700).catch(() => undefined);
    const temporary = `${recordPath(agentHome)}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify({ pid: process.pid, port, token, startedAt: new Date().toISOString() } satisfies PanelRecord), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, recordPath(agentHome));
    process.on("SIGTERM", () => { void shutdown(); });
    process.on("SIGINT", () => { void shutdown(); });
    // Keeps running until stopped, or 30 minutes after the last request.
    return await new Promise<Output>(() => undefined);
  }

  if (sub === "status") {
    const record = await running(agentHome);
    return { ok: true, command: "panel status", data: record === undefined ? { running: false } : { running: true, pid: record.pid, address: `http://127.0.0.1:${record.port}/`, startedAt: record.startedAt, note: "Run osseo panel to open it." } };
  }

  if (sub === "stop") {
    const record = await readRecord(agentHome);
    if (record !== undefined && alive(record.pid)) { try { process.kill(record.pid, "SIGTERM"); } catch { /* Already gone. */ } }
    await rm(recordPath(agentHome), { force: true });
    return { ok: true, command: "panel stop", data: { stopped: record !== undefined } };
  }

  if (sub !== "open") return { ok: false, command: "panel", error: "usage: osseo panel [open|status|stop]" };
  let record = await running(agentHome);
  if (record === undefined) {
    await rm(recordPath(agentHome), { force: true });
    (deps.spawnServe ?? (() => {
      const child = spawn(process.execPath, [paths.cliEntry, "panel", "serve"], { detached: true, stdio: "ignore", env: { ...process.env, OSSEO_HOME: agentHome } });
      child.on("error", () => undefined);
      child.unref();
    }))();
    for (let attempt = 0; attempt < 50 && record === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      record = existsSync(recordPath(agentHome)) ? await running(agentHome) : undefined;
    }
    if (record === undefined) return { ok: false, command: "panel", error: "panel_not_started: the panel server did not start within 5 s" };
  }
  const opened = (deps.openBrowser ?? defaultOpenBrowser)(`http://127.0.0.1:${record.port}/?t=${record.token}`);
  return opened
    ? { ok: true, command: "panel", data: `Opened the Osseo control panel in your browser (http://127.0.0.1:${record.port}/). It closes itself 30 minutes after its last use; osseo panel opens it again.` }
    : { ok: false, command: "panel", error: `browser_not_opened: no default browser could be started (${process.platform === "win32" ? "rundll32 url.dll" : process.platform === "darwin" ? "open" : "xdg-open"})` };
}
