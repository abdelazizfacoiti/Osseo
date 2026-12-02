import { spawn } from "node:child_process";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { captureDisplayFrame, isValidDisplay } from "@osseo/os-linux";
import { parseFlags } from "./flags.js";
import { WINDOWS_VIEWER_SCRIPT } from "@osseo/app-overlay";
import { createHiddenDesktop, HIDDEN_DESKTOP_NAME } from "@osseo/os-windows";
import { windowsSpawn } from "./tray.js";

/*
 * `osseo viewer start|stop|status`: small windows that show the agents' background displays. Several agents can
 * each work on their own display (one per session, recorded in run/background-displays/); `start` opens one
 * window per display that has none yet, or just `--display :N`. Each window is the GTK viewer (viewer.py) plus a
 * frame loop (`viewer frames`, internal), both detached. `stop` writes run/viewer.stop; every viewer process
 * watches for it and exits. The windows never write into the agent home; the PID files are written and removed
 * here (run/viewers/<display>.json). Pause, Resume and Stop act on every agent of this home.
 */

type Output = { ok: boolean; command: string; data?: unknown; error?: string; warnings?: string[] };

export interface SpawnedProcess { pid?: number | undefined; unref(): void }
export interface ViewerDeps {
  spawnProcess?: (command: string, args: string[], env: NodeJS.ProcessEnv) => SpawnedProcess;
  processAlive?: (pid: number) => boolean;
  /** Path of viewer.py. */
  scriptPath?: string;
  /** Node and CLI entry used for the buttons and the frame loop. */
  node?: string;
  entry?: string;
  env?: NodeJS.ProcessEnv;
  /** Test seam: defaults to this machine. */
  platform?: NodeJS.Platform;
}

interface PidRecord { pid: number; framesPid?: number; display: string; startedAt: string }

const runDir = (agentHome: string): string => path.join(agentHome, "run");
/** A display as a file name: ":90" -> "90", "osseo-bg-123" stays. */
const slotOf = (display: string): string => display.replace(/[^A-Za-z0-9-]/g, "") || "display";
const pidsDir = (agentHome: string): string => path.join(runDir(agentHome), "viewers");
const pidPath = (agentHome: string, display: string): string => path.join(pidsDir(agentHome), `${slotOf(display)}.json`);
const stopPath = (agentHome: string): string => path.join(runDir(agentHome), "viewer.stop");
const framesDir = (agentHome: string, display: string): string => path.join(runDir(agentHome), "viewer", slotOf(display));

function fail(command: string, error: string): Output { return { ok: false, command, error }; }

function defaultAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function defaultSpawn(command: string, args: string[], env: NodeJS.ProcessEnv): SpawnedProcess {
  const child = spawn(command, args, { detached: true, stdio: "ignore", shell: false, env, windowsHide: true });
  child.on("error", () => undefined);
  return child;
}

async function ensureRunDir(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function readPid(agentHome: string, display: string): Promise<PidRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(pidPath(agentHome, display), "utf8")) as Partial<PidRecord>;
    if (typeof value.pid === "number" && Number.isInteger(value.pid) && value.pid > 0 && typeof value.display === "string") return value as PidRecord;
  } catch { /* Missing or damaged: treated as not running. */ }
  return undefined;
}

async function writePid(agentHome: string, record: PidRecord): Promise<void> {
  await ensureRunDir(runDir(agentHome));
  await ensureRunDir(pidsDir(agentHome));
  const file = pidPath(agentHome, record.display);
  const temporary = `${file}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, file);
}

/** The viewer showing this display, or undefined. A PID file whose process is gone is removed. */
async function runningViewer(agentHome: string, display: string, alive: (pid: number) => boolean): Promise<PidRecord | undefined> {
  const record = await readPid(agentHome, display);
  if (record !== undefined && alive(record.pid)) return record;
  await rm(pidPath(agentHome, display), { force: true });
  return undefined;
}

/** Every running viewer. */
async function runningViewers(agentHome: string, alive: (pid: number) => boolean): Promise<PidRecord[]> {
  const names = await readdir(pidsDir(agentHome)).catch(() => [] as string[]);
  const found: PidRecord[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    try {
      const value = JSON.parse(await readFile(path.join(pidsDir(agentHome), name), "utf8")) as Partial<PidRecord>;
      if (typeof value.display !== "string") continue;
      const record = await runningViewer(agentHome, value.display, alive);
      if (record !== undefined) found.push(record);
    } catch { /* Being written or damaged. */ }
  }
  return found;
}

/**
 * The background displays the servers started: one record per session in run/background-displays/, and
 * run/background-display.json (the newest) for servers from before several displays were recorded.
 */
async function recordedDisplays(agentHome: string): Promise<string[]> {
  const displays: string[] = [];
  const directory = path.join(runDir(agentHome), "background-displays");
  for (const name of (await readdir(directory).catch(() => [] as string[])).filter((entry) => entry.endsWith(".json")).sort()) {
    try {
      const value = JSON.parse(await readFile(path.join(directory, name), "utf8")) as { display?: unknown };
      if (typeof value.display === "string" && !displays.includes(value.display)) displays.push(value.display);
    } catch { /* Being written. */ }
  }
  try {
    const value = JSON.parse(await readFile(path.join(runDir(agentHome), "background-display.json"), "utf8")) as { display?: unknown };
    if (typeof value.display === "string" && !displays.includes(value.display)) displays.push(value.display);
  } catch { /* None recorded. */ }
  return displays;
}

export async function viewerCommand(args: string[], agentHome: string, deps: ViewerDeps = {}): Promise<Output> {
  const parsed = parseFlags(args);
  const action = parsed.positional[0];
  const alive = deps.processAlive ?? defaultAlive;

  if (action === "start") {
    const asked = parsed.values.get("display");
    const displays = asked === undefined ? await recordedDisplays(agentHome) : [asked];
    if (displays.length === 0) return fail("viewer start", "no_display: no background display is running (set execution.placement to background), or pass --display :N");
    const windows = (deps.platform ?? process.platform) === "win32";
    for (const display of displays) {
      if (windows ? !HIDDEN_DESKTOP_NAME.test(display) : !isValidDisplay(display)) return fail("viewer start", windows ? "bad_display: the background desktop name is not one Osseo made" : "bad_display: use a value like :90");
    }
    const started: Array<{ pid: number; display: string }> = [];
    const already: PidRecord[] = [];
    await rm(stopPath(agentHome), { force: true });
    for (const [index, display] of displays.entries()) {
      const existing = await runningViewer(agentHome, display, alive);
      if (existing !== undefined) { already.push(existing); continue; }
      const one = windows ? await startWindowsViewer(agentHome, display, deps) : await startLinuxViewer(agentHome, display, deps, index);
      if (!one.ok) return one;
      started.push(one.data as { pid: number; display: string });
    }
    if (started.length === 0) return fail("viewer start", `viewer_already_running (pid ${already.map((record) => record.pid).join(", ")}); stop it with: osseo viewer stop`);
    const first = started[0]!;
    return { ok: true, command: "viewer start", data: { running: true, pid: first.pid, display: first.display, viewers: [...started, ...already.map((record) => ({ pid: record.pid, display: record.display }))] } };
  }

  if (action === "stop") {
    await ensureRunDir(runDir(agentHome));
    await writeFile(stopPath(agentHome), `${JSON.stringify({ at: new Date().toISOString() })}\n`, { encoding: "utf8", mode: 0o600 });
    return { ok: true, command: "viewer stop", data: { stopRequested: true } };
  }

  if (action === "status") {
    const records = await runningViewers(agentHome, alive);
    const record = records[0];
    return { ok: true, command: "viewer status", data: record === undefined ? { running: false, viewers: [] } : { running: true, pid: record.pid, display: record.display, startedAt: record.startedAt, viewers: records.map((one) => ({ pid: one.pid, display: one.display, startedAt: one.startedAt })) } };
  }

  if (action === "frames") return await frameLoop(agentHome, parsed.values.get("display"), Number(parsed.values.get("viewer-pid")), alive);

  return fail("viewer", "usage: osseo viewer start [--display :N] | stop | status");
}

/** Linux: the GTK window for one display, placed a little apart from the others, plus its frame loop. */
async function startLinuxViewer(agentHome: string, display: string, deps: ViewerDeps, index: number): Promise<Output> {
  const script = deps.scriptPath ?? fileURLToPath(new URL("../../app-overlay/runtime/viewer.py", import.meta.url));
  const node = deps.node ?? process.execPath;
  const entry = deps.entry ?? process.argv[1] ?? "";
  const spawnProcess = deps.spawnProcess ?? defaultSpawn;
  await ensureRunDir(path.dirname(framesDir(agentHome, display)));
  await ensureRunDir(framesDir(agentHome, display));
  const frame = path.join(framesDir(agentHome, display), "frame.png");
  // The window opens on the person's own display, so it inherits the caller's environment. Both children
  // also get this agent home, so the frame loop and the window use the same run folder as the server.
  const childEnv: NodeJS.ProcessEnv = { ...(deps.env ?? process.env), OSSEO_HOME: agentHome };
  const viewer = spawnProcess("python3", [script, "--frame", frame, "--agent-home", agentHome, "--node", node, "--entry", entry, "--title", `Osseo viewer ${display}`, "--offset", String(index)], childEnv);
  if (viewer.pid === undefined) return fail("viewer start", "viewer_spawn_failed");
  viewer.unref();
  const frames = spawnProcess(node, [entry, "viewer", "frames", "--display", display, "--viewer-pid", String(viewer.pid)], childEnv);
  frames.unref();
  await writePid(agentHome, { pid: viewer.pid, ...(frames.pid === undefined ? {} : { framesPid: frames.pid }), display, startedAt: new Date().toISOString() });
  return { ok: true, command: "viewer start", data: { pid: viewer.pid, display } };
}

/** Windows: the PowerShell viewer window plus the same frame loop, reading the hidden desktop by name. */
async function startWindowsViewer(agentHome: string, desktop: string, deps: ViewerDeps): Promise<Output> {
  const node = deps.node ?? process.execPath;
  const entry = deps.entry ?? process.argv[1] ?? "";
  await ensureRunDir(path.dirname(framesDir(agentHome, desktop)));
  await ensureRunDir(framesDir(agentHome, desktop));
  const frame = path.join(framesDir(agentHome, desktop), "frame.png");
  const script = path.join(runDir(agentHome), "windows-viewer.ps1");
  await writeFile(script, WINDOWS_VIEWER_SCRIPT, "utf8");
  const childEnv: NodeJS.ProcessEnv = { ...(deps.env ?? process.env), OSSEO_HOME: agentHome };
  // Paths travel in the environment, so none is ever parsed as PowerShell.
  const viewer = (deps.spawnProcess ?? windowsSpawn)("powershell.exe", ["-NoLogo", "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", script], { ...childEnv, OSSEO_VIEWER_HOME: agentHome, OSSEO_VIEWER_NODE: node, OSSEO_VIEWER_ENTRY: entry, OSSEO_VIEWER_FRAME: frame });
  if (viewer.pid === undefined) return fail("viewer start", "viewer_spawn_failed");
  viewer.unref();
  const frames = (deps.spawnProcess ?? defaultSpawn)(node, [entry, "viewer", "frames", "--display", desktop, "--viewer-pid", String(viewer.pid)], childEnv);
  frames.unref();
  await writePid(agentHome, { pid: viewer.pid, ...(frames.pid === undefined ? {} : { framesPid: frames.pid }), display: desktop, startedAt: new Date().toISOString() });
  return { ok: true, command: "viewer start", data: { pid: viewer.pid, display: desktop } };
}

/** One picture of the hidden desktop's front window, written whole (temp file, then rename). */
async function captureWindowsFrame(desktop: string, directory: string): Promise<{ ok: boolean }> {
  try {
    const opened = createHiddenDesktop({ name: desktop, open: true });
    try {
      const shot = opened.frame();
      if (shot === undefined) return { ok: true };
      const temporary = path.join(directory, `frame.png.tmp-${process.pid}`);
      await writeFile(temporary, shot.png);
      await rename(temporary, path.join(directory, "frame.png"));
      return { ok: true };
    } finally { opened.close(); }
  } catch { return { ok: false }; }
}

/**
 * Internal: capture the display about twice a second into run/viewer/<display>/frame.png until the window is
 * gone or run/viewer.stop appears; then remove the PID file.
 */
async function frameLoop(agentHome: string, display: string | undefined, viewerPid: number, alive: (pid: number) => boolean): Promise<Output> {
  const windows = process.platform === "win32";
  if (display === undefined || (windows ? !HIDDEN_DESKTOP_NAME.test(display) : !isValidDisplay(display))) return fail("viewer frames", "bad_display");
  const { existsSync } = await import("node:fs");
  let failures = 0;
  while (!existsSync(stopPath(agentHome)) && (!Number.isInteger(viewerPid) || alive(viewerPid))) {
    const result = windows ? await captureWindowsFrame(display, framesDir(agentHome, display)) : await captureDisplayFrame(display, { directory: framesDir(agentHome, display), timeoutMs: 3_000 });
    failures = result.ok ? 0 : failures + 1;
    if (failures >= 60) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const record = await readPid(agentHome, display);
  if (record !== undefined && record.pid === viewerPid) await rm(pidPath(agentHome, display), { force: true });
  await rm(path.join(framesDir(agentHome, display), "frame.png"), { force: true });
  return { ok: true, command: "viewer frames", data: { ended: true } };
}
