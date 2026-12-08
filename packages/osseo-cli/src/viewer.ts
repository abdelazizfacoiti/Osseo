import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { captureDisplayFrame, hideHostWindow, isValidDisplay, showHostWindow, signalHostWindow } from "@osseo/os-linux";
import { parseFlags } from "./flags.js";
import { WINDOWS_VIEWER_SCRIPT } from "@osseo/app-overlay";
import { createHiddenDesktop, HIDDEN_DESKTOP_NAME } from "@osseo/os-windows";
import { windowsSpawn } from "./tray.js";

/*
 * `osseo viewer start|stop|status`: windows that show the agents' background displays. Several agents can each
 * work on their own display (one per session, recorded in run/background-displays/). On Linux `start` opens one
 * window for all of them (a tile per agent, click one to see it whole; new agents appear by themselves), with
 * one frame loop for every display (`viewer frames --all`). `--separate` opens one window per display instead,
 * as Windows does, and `--display :N` shows only that display. Each window is the GTK viewer (viewer.py) plus a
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
  /** Whether a recorded display still runs (default: its X socket exists). */
  displayLive?: (display: string) => boolean;
}

interface PidRecord { pid: number; framesPid?: number; display: string; startedAt: string }

const runDir = (agentHome: string): string => path.join(agentHome, "run");
/** A display as a file name: ":90" -> "90", "osseo-bg-123" stays. */
const slotOf = (display: string): string => display.replace(/[^A-Za-z0-9-]/g, "") || "display";
const pidsDir = (agentHome: string): string => path.join(runDir(agentHome), "viewers");
const pidPath = (agentHome: string, display: string): string => path.join(pidsDir(agentHome), `${slotOf(display)}.json`);
const stopPath = (agentHome: string): string => path.join(runDir(agentHome), "viewer.stop");
const framesDir = (agentHome: string, display: string): string => path.join(runDir(agentHome), "viewer", slotOf(display));
/** The PID file name of the window that shows every agent. */
const ALL = "all";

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
/** A Linux display is live while its X socket exists; a record left by a server that died names a dead one. */
function displayLive(display: string): boolean {
  const match = /^:(\d+)$/.exec(display);
  return match === null || existsSync(`/tmp/.X11-unix/X${match[1]}`);
}

/** The pid of a recorded display's holder window (hidden displays only), from its server's record. */
async function recordedHostWindowPid(agentHome: string, display: string): Promise<number | undefined> {
  const directory = path.join(runDir(agentHome), "background-displays");
  for (const name of (await readdir(directory).catch(() => [] as string[])).filter((entry) => entry.endsWith(".json"))) {
    try {
      const value = JSON.parse(await readFile(path.join(directory, name), "utf8")) as { display?: unknown; hostWindowPid?: unknown };
      if (value.display === display && typeof value.hostWindowPid === "number") return value.hostWindowPid;
    } catch { /* Being written. */ }
  }
  return undefined;
}

async function recordedDisplays(agentHome: string, live: (display: string) => boolean = displayLive): Promise<string[]> {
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
  return displays.filter(live);
}

export async function viewerCommand(args: string[], agentHome: string, deps: ViewerDeps = {}): Promise<Output> {
  const parsed = parseFlags(args);
  const action = parsed.positional[0];
  const alive = deps.processAlive ?? defaultAlive;

  if (action === "start") {
    const asked = parsed.values.get("display");
    const displays = asked === undefined ? await recordedDisplays(agentHome, deps.displayLive) : [asked];
    if (displays.length === 0) return fail("viewer start", "no_display: no agent is working in the background, so there is nothing to show yet. Move one there first (osseo panel, under Agents, or osseo placement background), or pass --display :N");
    const windows = (deps.platform ?? process.platform) === "win32";
    if (asked === undefined && !parsed.flags.has("separate")) {
      for (const display of displays) if (windows ? !HIDDEN_DESKTOP_NAME.test(display) : !isValidDisplay(display)) return fail("viewer start", windows ? "bad_display: the background desktop name is not one Osseo made" : "bad_display: use a value like :90");
      await rm(stopPath(agentHome), { force: true });
      // Several agents' servers may ask at the same moment: one start at a time, under an exclusive lock file.
      const lock = path.join(runDir(agentHome), "viewer-start.lock");
      if (!(await takeStartLock(lock))) return fail("viewer start", "viewer_already_running: another start is under way");
      let grid: Output;
      try {
        const existing = await runningViewer(agentHome, ALL, alive);
        if (existing !== undefined) return fail("viewer start", `viewer_already_running (pid ${existing.pid}); stop it with: osseo viewer stop`);
        grid = windows ? await startWindowsViewer(agentHome, ALL, deps) : await startLinuxGrid(agentHome, deps);
      } finally {
        await rm(lock, { force: true });
      }
      if (!grid.ok) return grid;
      const pid = (grid.data as { pid: number }).pid;
      return { ok: true, command: "viewer start", data: { running: true, pid, display: ALL, displays, viewers: [{ pid, display: ALL }] } };
    }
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

  if (action === "show" || action === "hide") {
    // `show`: bring one agent's background desktop in front of the person so they can use it themselves (the
    // viewer's Take control); `hide`: put it away again. Only displays an Osseo server recorded.
    const display = parsed.values.get("display") ?? "";
    if (!isValidDisplay(display) || !(await recordedDisplays(agentHome, deps.displayLive)).includes(display)) return fail(`viewer ${action}`, "unknown_display: not a background display Osseo started");
    const env = deps.env ?? process.env;
    const holder = await recordedHostWindowPid(agentHome, display);
    const done = holder !== undefined
      ? await signalHostWindow(holder, display, action === "show", env)
      : action === "show" ? await showHostWindow(display, env) : await hideHostWindow(display, env);
    return done ? { ok: true, command: `viewer ${action}`, data: { display, shown: action === "show" } } : fail(`viewer ${action}`, "window_not_found");
  }

  if (action === "guide-click") {
    // Internal, run by the viewer on a real click on its picture: where on the hidden desktop the person clicked.
    const desktop = parsed.values.get("desktop") ?? "";
    const x = Number(parsed.values.get("x"));
    const y = Number(parsed.values.get("y"));
    if (!HIDDEN_DESKTOP_NAME.test(desktop) || !Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x) > 100_000 || Math.abs(y) > 100_000) return fail("viewer guide-click", "bad_click");
    await ensureRunDir(framesDir(agentHome, desktop));
    const file = path.join(framesDir(agentHome, desktop), "guide-click.json");
    const temporary = `${file}.tmp-${process.pid}`;
    await writeFile(temporary, JSON.stringify({ x, y, at: Date.now() }), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, file);
    return { ok: true, command: "viewer guide-click", data: { x, y } };
  }

  if (action === "frames") {
    if (parsed.flags.has("all")) return await allFramesLoop(agentHome, Number(parsed.values.get("viewer-pid")), alive);
    return await frameLoop(agentHome, parsed.values.get("display"), Number(parsed.values.get("viewer-pid")), alive);
  }

  return fail("viewer", "usage: osseo viewer start [--display :N] [--separate] | show|hide --display :N | stop | status");
}

/** Creates the lock file exclusively; a lock older than 15 s (a start that died) is taken over. */
async function takeStartLock(lock: string): Promise<boolean> {
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return true;
    } catch {
      const age = await stat(lock).then((info) => Date.now() - info.mtimeMs).catch(() => 0);
      if (age < 15_000) return false;
      await rm(lock, { force: true });
    }
  }
  return false;
}

/** Linux: one window for every agent's display, and one frame loop that pictures each recorded display. */
async function startLinuxGrid(agentHome: string, deps: ViewerDeps): Promise<Output> {
  const script = deps.scriptPath ?? fileURLToPath(new URL("../../app-overlay/runtime/viewer.py", import.meta.url));
  const node = deps.node ?? process.execPath;
  const entry = deps.entry ?? process.argv[1] ?? "";
  const spawnProcess = deps.spawnProcess ?? defaultSpawn;
  const root = path.join(runDir(agentHome), "viewer");
  await ensureRunDir(runDir(agentHome));
  await ensureRunDir(root);
  const childEnv: NodeJS.ProcessEnv = { ...(deps.env ?? process.env), OSSEO_HOME: agentHome };
  const viewer = spawnProcess("python3", [script, "--grid", root, "--agent-home", agentHome, "--node", node, "--entry", entry, "--title", "Osseo agents"], childEnv);
  if (viewer.pid === undefined) return fail("viewer start", "viewer_spawn_failed");
  viewer.unref();
  const frames = spawnProcess(node, [entry, "viewer", "frames", "--all", "--viewer-pid", String(viewer.pid)], childEnv);
  frames.unref();
  await writePid(agentHome, { pid: viewer.pid, ...(frames.pid === undefined ? {} : { framesPid: frames.pid }), display: ALL, startedAt: new Date().toISOString() });
  return { ok: true, command: "viewer start", data: { pid: viewer.pid, display: ALL } };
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

/**
 * Windows: the PowerShell viewer window plus the frame loop. For one hidden desktop, or (`ALL`) the agents window
 * that shows every one as a tile.
 */
async function startWindowsViewer(agentHome: string, desktop: string, deps: ViewerDeps): Promise<Output> {
  const grid = desktop === ALL;
  const node = deps.node ?? process.execPath;
  const entry = deps.entry ?? process.argv[1] ?? "";
  const root = path.join(runDir(agentHome), "viewer");
  await ensureRunDir(runDir(agentHome));
  await ensureRunDir(root);
  if (!grid) await ensureRunDir(framesDir(agentHome, desktop));
  const script = path.join(runDir(agentHome), "windows-viewer.ps1");
  await writeFile(script, WINDOWS_VIEWER_SCRIPT, "utf8");
  const childEnv: NodeJS.ProcessEnv = { ...(deps.env ?? process.env), OSSEO_HOME: agentHome };
  // Paths travel in the environment, so none is ever parsed as PowerShell.
  const viewer = (deps.spawnProcess ?? windowsSpawn)("powershell.exe", ["-NoLogo", "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", script], {
    ...childEnv, OSSEO_VIEWER_HOME: agentHome, OSSEO_VIEWER_NODE: node, OSSEO_VIEWER_ENTRY: entry,
    ...(grid
      ? { OSSEO_VIEWER_ROOT: root, OSSEO_VIEWER_TITLE: "Osseo agents", OSSEO_VIEWER_DESKTOP: "", OSSEO_VIEWER_FRAME: path.join(root, "frame.png") }
      : { OSSEO_VIEWER_ROOT: "", OSSEO_VIEWER_TITLE: `Osseo viewer ${desktop}`, OSSEO_VIEWER_DESKTOP: desktop, OSSEO_VIEWER_FRAME: path.join(framesDir(agentHome, desktop), "frame.png") })
  });
  if (viewer.pid === undefined) return fail("viewer start", "viewer_spawn_failed");
  viewer.unref();
  const frames = (deps.spawnProcess ?? defaultSpawn)(node, [entry, "viewer", "frames", ...(grid ? ["--all"] : ["--display", desktop]), "--viewer-pid", String(viewer.pid)], childEnv);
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
      // Which window the picture is and where it sits on the hidden desktop: the viewer places guide marks with it.
      const meta = path.join(directory, `frame.json.tmp-${process.pid}`);
      await writeFile(meta, JSON.stringify({ hwnd: shot.hwnd, x: shot.x, y: shot.y, width: shot.width, height: shot.height }));
      await rename(meta, path.join(directory, "frame.json"));
      return { ok: true };
    } finally { opened.close(); }
  } catch { return { ok: false }; }
}

/**
 * Internal, for the window that shows every agent: about twice a second, picture each recorded display into
 * run/viewer/<display>/frame.png, until the window is gone or run/viewer.stop appears. A display that is no
 * longer recorded loses its picture.
 */
async function allFramesLoop(agentHome: string, viewerPid: number, alive: (pid: number) => boolean): Promise<Output> {
  const { existsSync } = await import("node:fs");
  let shown: string[] = [];
  const windows = process.platform === "win32";
  while (!existsSync(stopPath(agentHome)) && (!Number.isInteger(viewerPid) || alive(viewerPid))) {
    const displays = (await recordedDisplays(agentHome)).filter((display) => windows ? HIDDEN_DESKTOP_NAME.test(display) : isValidDisplay(display));
    for (const gone of shown.filter((display) => !displays.includes(display))) await rm(framesDir(agentHome, gone), { recursive: true, force: true });
    shown = displays;
    await Promise.all(displays.map(async (display) => {
      await ensureRunDir(framesDir(agentHome, display));
      if (windows) await captureWindowsFrame(display, framesDir(agentHome, display));
      else await captureDisplayFrame(display, { directory: framesDir(agentHome, display), timeoutMs: 3_000 });
    }));
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const record = await readPid(agentHome, ALL);
  if (record !== undefined && record.pid === viewerPid) await rm(pidPath(agentHome, ALL), { force: true });
  for (const display of shown) await rm(path.join(framesDir(agentHome, display), "frame.png"), { force: true });
  return { ok: true, command: "viewer frames", data: { ended: true } };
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
