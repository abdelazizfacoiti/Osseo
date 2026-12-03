import { execFile, spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";

/*
 * A nested X display (Xephyr) the agent can work in while the person keeps
 * their own screen, mouse, and keyboard. The nested screen shows up as one
 * window on the person's desktop that they can watch, minimize, or close.
 *
 * Everything that acts on the desktop (screenshots, input, windows, app
 * launch) is pointed at it by passing `env` with the nested DISPLAY. It has no
 * window manager unless one is installed in it: windows open at the corner and
 * "active window" means X input focus, which the desktop layer handles.
 */

export interface BackgroundDisplayOptions {
  width?: number;
  height?: number;
  /** First display number to try. */
  firstDisplay?: number;
  /** Part of the work area's width that Osseo's own side dock may take later (0.18 for the default dock). */
  reserveWidthFraction?: number;
  env?: NodeJS.ProcessEnv;
  executable?: string;
  startupTimeoutMs?: number;
  /** Start a private accessibility bus for the display (default true). */
  accessibility?: boolean;
  /**
   * Keep the display off the person's screen: Xephyr draws into an unmapped holder window (runtime/host_window.py)
   * that the window manager never sees until showHost maps it. The viewer shows the display meanwhile.
   */
  hidden?: boolean;
}

export type BackgroundDisplayResult =
  | { ok: true; display: string; env: NodeJS.ProcessEnv; stop: () => Promise<void>; accessibility: boolean; hostOrigin: () => Promise<{ x: number; y: number } | undefined>; showHost: () => Promise<boolean>; hideHost: () => Promise<boolean>; hostWindowPid?: number; width: number; height: number; /** False once the display's X server has ended (closed, killed or crashed). */ alive: () => boolean }
  | { ok: false; reason: string };

export function findXephyr(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const directory of (env.PATH ?? "").split(path.delimiter)) {
    if (directory === "") continue;
    const candidate = path.join(directory, "Xephyr");
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* Keep looking. */ }
  }
  return undefined;
}

function displayInUse(number: number): boolean {
  return existsSync(`/tmp/.X11-unix/X${number}`) || existsSync(`/tmp/.X${number}-lock`);
}

/** Environment for desktop commands aimed at the nested display. */
export function backgroundEnvironment(base: NodeJS.ProcessEnv, display: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, DISPLAY: display, XDG_SESSION_TYPE: "x11" };
  // The nested server has its own authority rules; the person's cookie is for their display.
  delete env.XAUTHORITY;
  delete env.WAYLAND_DISPLAY;
  return env;
}

/**
 * The background display's size: 1280x800, or smaller so that its window, title bar included, fits the person's work
 * area. A display larger than the work area was shrunk by the window manager when shown (Take control, a guide):
 * the guide refused to draw and the person saw a cut-off desktop. Exported for tests.
 */
export function fitBackgroundSize(workArea: { width: number; height: number } | undefined, reserveWidthFraction = 0): { width: number; height: number } {
  if (workArea === undefined) return { width: 1280, height: 800 };
  workArea = { width: workArea.width * (1 - Math.max(0, Math.min(0.5, reserveWidthFraction))), height: workArea.height };
  const fit = (value: number, limit: number, floor: number): number => Math.max(floor, Math.min(limit, Math.floor(value / 8) * 8));
  return { width: fit(workArea.width - 32, 1280, 800), height: fit(workArea.height - 72, 800, 600) };
}

/** The person's work area (_NET_WORKAREA of the first desktop), or undefined without a window manager or xprop. */
async function personWorkArea(env: NodeJS.ProcessEnv): Promise<{ width: number; height: number } | undefined> {
  const out = await run("xprop", ["-root", "_NET_WORKAREA"], env);
  const hit = out === undefined ? null : /=\s*-?\d+,\s*-?\d+,\s*(\d+),\s*(\d+)/.exec(out);
  return hit === null ? undefined : { width: Number(hit[1]), height: Number(hit[2]) };
}

export async function startBackgroundDisplay(options: BackgroundDisplayOptions = {}): Promise<BackgroundDisplayResult> {
  const base = options.env ?? process.env;
  const executable = options.executable ?? findXephyr(base);
  if (executable === undefined) return { ok: false, reason: "Xephyr is not installed (apt package xserver-xephyr)." };
  if (base.DISPLAY === undefined || base.DISPLAY === "") return { ok: false, reason: "A nested display needs a running X session to appear in." };
  const fitted = options.width === undefined || options.height === undefined ? fitBackgroundSize(await personWorkArea(base), options.reserveWidthFraction ?? 0) : undefined;
  const width = options.width ?? fitted!.width;
  const height = options.height ?? fitted!.height;
  let started: { child: ChildProcess; number: number; holder?: ChildProcess } | undefined;
  let lastReason = "No free display number between :90 and :119.";
  for (let number = options.firstDisplay ?? 90; number < 120 && started === undefined; number += 1) {
    if (claimedDisplays.has(number) || displayInUse(number)) continue;
    // Claimed before anything awaits, so sessions starting at the same moment in one process take different numbers.
    claimedDisplays.add(number);
    const attempt = await launchXephyr(executable, number, width, height, base, options);
    if (attempt.ok) { started = { child: attempt.child, number, ...(attempt.holder === undefined ? {} : { holder: attempt.holder }) }; break; }
    claimedDisplays.delete(number);
    lastReason = attempt.reason;
    if (!attempt.retry) return { ok: false, reason: attempt.reason };
  }
  if (started === undefined) return { ok: false, reason: lastReason };
  const { child, number, holder } = started;
  const display = `:${number}`;
  let exited = false;
  // Set once the private bus runs: a display that dies takes its bus and AT-SPI launcher with it at once, instead of
  // leaving them until the session's next call (an idle session kept them for hours).
  let stopBus: (() => Promise<void>) | undefined;
  child.once("exit", () => { exited = true; claimedDisplays.delete(number); holder?.kill("SIGTERM"); void stopBus?.().catch(() => undefined); });
  const stop = (): Promise<void> => new Promise((resolve) => {
    if (exited) { resolve(); return; }
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.kill("SIGTERM");
  });
  const env = backgroundEnvironment(base, display);
  // An empty nested screen is pure black, and Tesseract finds no text at all in a picture that is mostly black
  // around a window. A plain dark gray behind the windows, as a wallpaper would be, keeps OCR working.
  const xsetroot = findOnPath("xsetroot", base);
  if (xsetroot !== undefined) await run(xsetroot, ["-solid", "#3c3f41"], env);
  const a11y = options.accessibility === false ? undefined : await startBackgroundAccessibility(display, env);
  if (a11y !== undefined) {
    stopBus = a11y.stop;
    if (exited) void a11y.stop().catch(() => undefined);
    // Apps there also get the private bus as their session bus. Single-instance apps (GNOME apps, Firefox) look for
    // a running copy on the session bus and hand the start to it, which would open the window on the person's
    // screen (or a display that is gone); on their own bus they start fresh on the background display.
    Object.assign(env, a11yEnvironment(a11y.address), { DBUS_SESSION_BUS_ADDRESS: a11y.busAddress });
  }
  const stopAll = async (): Promise<void> => { await a11y?.stop(); await stop(); };
  const holderPid = holder?.pid;
  return {
    ok: true, display, env, stop: stopAll, accessibility: a11y !== undefined, alive: () => !exited, width, height,
    hostOrigin: () => hostWindowOrigin(display, width, height, base),
    showHost: () => holderPid === undefined ? showHostWindow(display, base) : signalHostWindow(holderPid, display, true, base),
    hideHost: () => holderPid === undefined ? hideHostWindow(display, base) : signalHostWindow(holderPid, display, false, base),
    ...(holderPid === undefined ? {} : { hostWindowPid: holderPid })
  };
}

/** Display numbers this process is starting or running; a check of the X lock files alone races between sessions. */
const claimedDisplays = new Set<number>();

const HOST_WINDOW_SCRIPT = fileURLToPath(new URL("../runtime/host_window.py", import.meta.url));

/** The pid in /tmp/.X<n>-lock: the X server that really owns display n. */
function lockOwner(number: number): number | undefined {
  try {
    const pid = Number(readFileSync(`/tmp/.X${number}-lock`, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Starts the unmapped holder window and reads its id; undefined when it cannot (then Xephyr gets its own window). */
function startHolder(width: number, height: number, title: string, env: NodeJS.ProcessEnv): Promise<{ child: ChildProcess; id: string } | undefined> {
  const python = findOnPath("python3", env);
  if (python === undefined || !existsSync(HOST_WINDOW_SCRIPT)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const child = spawn(python, [HOST_WINDOW_SCRIPT, String(width), String(height), title], { stdio: ["ignore", "pipe", "ignore"], env });
    let text = "";
    const done = (value: { child: ChildProcess; id: string } | undefined): void => { clearTimeout(timer); child.stdout?.removeAllListeners("data"); resolve(value); };
    const timer = setTimeout(() => { child.kill("SIGTERM"); done(undefined); }, 4_000);
    child.once("error", () => done(undefined));
    child.once("exit", () => done(undefined));
    child.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const line = text.split("\n")[0]?.trim() ?? "";
      if (text.includes("\n")) done(/^\d+$/.test(line) ? { child, id: line } : (child.kill("SIGTERM"), undefined));
    });
  });
}

type Launch = { ok: true; child: ChildProcess; holder?: ChildProcess } | { ok: false; reason: string; retry: boolean };

/**
 * Starts Xephyr on one display number and proves the display is its own: the lock file must name this Xephyr's pid.
 * Another server that won the number makes this one exit, and the caller tries the next number.
 */
async function launchXephyr(executable: string, number: number, width: number, height: number, base: NodeJS.ProcessEnv, options: BackgroundDisplayOptions): Promise<Launch> {
  const display = `:${number}`;
  const holder = options.hidden === true ? await startHolder(width, height, hostWindowTitle(display), base) : undefined;
  const placement = holder === undefined ? ["-title", hostWindowTitle(display)] : ["-parent", holder.id];
  // -parent must come before -screen: the other way round Xephyr also makes its own top-level window
  // ("Xephyr on :N.0"), which the window manager shows on the person's screen next to the holder.
  const child: ChildProcess = spawn(executable, [display, ...placement, "-screen", `${width}x${height}`, "-no-host-grab", "-noreset", "-nolisten", "tcp"], { stdio: "ignore", env: base });
  let exited = false;
  child.once("exit", () => { exited = true; });
  child.once("error", () => { exited = true; });
  const deadline = Date.now() + (options.startupTimeoutMs ?? 8_000);
  for (;;) {
    if (!exited && existsSync(`/tmp/.X11-unix/X${number}`) && lockOwner(number) === child.pid) {
      // Settled: still running a moment later, so it did not lose the number after writing the lock.
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (!exited) return { ok: true, child, ...(holder === undefined ? {} : { holder: holder.child }) };
    }
    if (exited || Date.now() > deadline) {
      if (!exited) child.kill("SIGTERM");
      holder?.child.kill("SIGTERM");
      const taken = lockOwner(number) !== undefined && lockOwner(number) !== child.pid;
      return { ok: false, reason: exited ? "Xephyr exited during startup." : "Xephyr did not open its display in time.", retry: taken };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Maps (show) or unmaps (hide) the holder window of a hidden background display, and checks that it did. */
export async function signalHostWindow(pid: number, display: string, show: boolean, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!isHostWindowProcess(pid)) return false;
  try { process.kill(pid, show ? "SIGUSR1" : "SIGUSR2"); } catch { return false; }
  for (let tries = 0; tries < 15; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const id = await hostWindowId(display, env);
    const info = id === undefined ? undefined : await run("xwininfo", ["-id", id], env);
    if (info !== undefined && /Map State:\s*IsViewable/.test(info) === show) return true;
  }
  return false;
}

/** Whether pid is a running host_window.py (so a pid from a record is never signalled blindly). */
export function isHostWindowProcess(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").some((part) => part.endsWith("host_window.py"));
  } catch {
    return false;
  }
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(command, args, { env, timeout: 2_000 }, (error, stdout) => resolve(error === null ? String(stdout) : undefined));
  });
}

/** The title of a background display's own window on the person's screen; it names the display. */
export function hostWindowTitle(display: string): string {
  return `Osseo background desktop ${display}`;
}

/** The background display's own window on the person's screen (found by its title), or undefined. */
export async function hostWindowId(display: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const title = hostWindowTitle(display).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = await run("xdotool", ["search", "--name", `^${title}$`], env);
  return found?.split("\n").map((line) => line.trim()).find((line) => /^\d+$/.test(line));
}

async function hostWindowState(id: string, env: NodeJS.ProcessEnv): Promise<string> {
  return (await run("xprop", ["-id", id, "_NET_WM_STATE"], env)) ?? "";
}

/**
 * Hides a background display's window: minimized, then kept out of the dock, the window list and Alt+Tab (GNOME
 * refuses to minimize a window already marked that way, so the order matters). The display keeps running and is
 * still pictured; only its window leaves the person's screen. True when it is hidden.
 */
export async function hideHostWindow(display: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const id = await hostWindowId(display, env);
  if (id === undefined) return false;
  await run("xdotool", ["windowminimize", id], env);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await run("wmctrl", ["-i", "-r", id, "-b", "add,skip_taskbar,skip_pager"], env);
  return (await hostWindowState(id, env)).includes("_NET_WM_STATE_HIDDEN");
}

/** Brings a background display's window back in front of the person, so they can use that desktop themselves. */
export async function showHostWindow(display: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const id = await hostWindowId(display, env);
  if (id === undefined) return false;
  await run("wmctrl", ["-i", "-r", id, "-b", "remove,skip_taskbar,skip_pager"], env);
  await run("wmctrl", ["-i", "-a", id], env);
  await new Promise((resolve) => setTimeout(resolve, 300));
  return !(await hostWindowState(id, env)).includes("_NET_WM_STATE_HIDDEN");
}

/**
 * Where the nested display's picture sits on the person's screen: the top-left corner of Xephyr's own window
 * (the one exactly the display's size) on the person's display. Undefined when it is hidden or not found.
 * Guide marks for the background display are drawn there, so they land over the right control.
 */
export async function hostWindowOrigin(display: string, width: number, height: number, env: NodeJS.ProcessEnv): Promise<{ x: number; y: number } | undefined> {
  const id = await hostWindowId(display, env);
  if (id === undefined || (await hostWindowState(id, env)).includes("_NET_WM_STATE_HIDDEN")) return undefined;
  const info = await run("xwininfo", ["-id", id], env);
  if (info === undefined || !/Map State:\s*IsViewable/.test(info)) return undefined;
  const value = (label: string): number | undefined => { const match = new RegExp(`${label}:\\s*(-?\\d+)`).exec(info); return match === null ? undefined : Number(match[1]); };
  // GNOME may give a restored window a little more room than the display; the picture still starts top-left.
  if ((value("Width") ?? 0) < width || (value("Height") ?? 0) < height) return undefined;
  const x = value("Absolute upper-left X");
  const y = value("Absolute upper-left Y");
  return x === undefined || y === undefined ? undefined : { x, y };
}

/*
 * Accessibility and the session bus for the background display. AT-SPI's bus is per login session, so apps on a
 * nested display would join the person's own bus and a query could reach their windows. Each background display
 * gets a private D-Bus daemon instead, which runs the AT-SPI bus launcher for that display. Every app started
 * there and the accessibility worker get the AT-SPI address in AT_SPI_BUS_ADDRESS, and the apps use the private
 * daemon as their session bus. The person's own session bus is not touched.
 */
const LAUNCHERS = ["/usr/libexec/at-spi-bus-launcher", "/usr/lib/at-spi2-core/at-spi-bus-launcher", "/usr/lib/x86_64-linux-gnu/at-spi-bus-launcher", "/usr/lib/at-spi-bus-launcher", "/usr/lib/at-spi2/at-spi-bus-launcher"];

/** What apps on the background display need to talk to its private accessibility bus. */
export function a11yEnvironment(address: string): NodeJS.ProcessEnv {
  return {
    AT_SPI_BUS_ADDRESS: address,
    // GTK and Firefox read the person's accessibility switch; Qt and Chrome need theirs turned on.
    GNOME_ACCESSIBILITY: "1",
    QT_ACCESSIBILITY: "1",
    QT_LINUX_ACCESSIBILITY_ALWAYS_ON: "1",
    ACCESSIBILITY_ENABLED: "1"
  };
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const directory of (env.PATH ?? "").split(path.delimiter)) {
    if (directory === "") continue;
    const candidate = path.join(directory, name);
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* Keep looking. */ }
  }
  return undefined;
}

/**
 * The private bus's configuration: a session bus listening in `directory`, whose activatable services are the
 * person's usual session services except the desktop portal. Started on a bus that is not the GNOME session's,
 * the portal waits about 25 s for parts of that session, and GTK 4 apps wait for the portal before showing a
 * window; without it they start in under a second.
 */
function writePrivateBusConfig(directory: string, env: NodeJS.ProcessEnv): string {
  const services = path.join(directory, "services");
  mkdirSync(services, { mode: 0o700 });
  const dataDirs = [env.XDG_DATA_HOME ?? path.join(env.HOME ?? os.homedir(), ".local", "share"), ...(env.XDG_DATA_DIRS ?? "/usr/local/share:/usr/share").split(":")];
  for (const dataDir of dataDirs) {
    if (dataDir === "") continue;
    let names: string[];
    try { names = readdirSync(path.join(dataDir, "dbus-1", "services")); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".service") || /portal/i.test(name) || existsSync(path.join(services, name))) continue;
      try { symlinkSync(path.join(dataDir, "dbus-1", "services", name), path.join(services, name)); } catch { /* Skip one service. */ }
    }
  }
  const xml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const file = path.join(directory, "bus.conf");
  writeFileSync(file, [
    '<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">',
    "<busconfig>",
    "  <type>session</type>",
    "  <keep_umask/>",
    `  <listen>unix:path=${xml(path.join(directory, "bus"))}</listen>`,
    "  <auth>EXTERNAL</auth>",
    `  <servicedir>${xml(services)}</servicedir>`,
    '  <policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy>',
    "</busconfig>",
    ""
  ].join("\n"), { mode: 0o600 });
  return file;
}

/** The environment without an AT-SPI bus address; exported for tests. */
export function withoutAccessibilityBus(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { AT_SPI_BUS_ADDRESS: _ignored, ...rest } = env;
  return rest;
}

export async function startBackgroundAccessibility(display: string, env: NodeJS.ProcessEnv): Promise<{ address: string; busAddress: string; stop: () => Promise<void> } | undefined> {
  const launcher = LAUNCHERS.find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
  const daemon = findOnPath("dbus-daemon", env);
  const send = findOnPath("dbus-send", env);
  if (launcher === undefined || daemon === undefined || send === undefined) return undefined;
  let directory: string;
  try { directory = mkdtempSync(path.join(os.tmpdir(), "osseo-a11y-")); } catch { return undefined; }
  const busAddress = `unix:path=${path.join(directory, "bus")}`;
  const configFile = writePrivateBusConfig(directory, env);
  // An AT_SPI_BUS_ADDRESS inherited from the person's session (or an outer display) is passed by the launcher's bus
  // to the registry it starts, which then joined that other bus: this display had no registry and every
  // accessibility query timed out. The launcher must start from a clean slate.
  env = withoutAccessibilityBus(env);
  const children: ChildProcess[] = [];
  const stop = async (): Promise<void> => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 1_500);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        child.kill("SIGTERM");
      });
    }
    try { rmSync(directory, { recursive: true, force: true }); } catch { /* Already gone. */ }
  };
  try {
    children.push(spawn(daemon, [`--config-file=${configFile}`, "--nofork", "--nopidfile"], { stdio: "ignore", env }));
    for (let i = 0; i < 40 && !existsSync(path.join(directory, "bus")); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    if (!existsSync(path.join(directory, "bus"))) { await stop(); return undefined; }
    const privateEnv = { ...env, DISPLAY: display, DBUS_SESSION_BUS_ADDRESS: busAddress };
    children.push(spawn(launcher, ["--launch-immediately"], { stdio: "ignore", env: privateEnv }));
    let address: string | undefined;
    for (let i = 0; i < 30 && address === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      address = await new Promise<string | undefined>((resolve) => {
        execFile(send, [`--bus=${busAddress}`, "--print-reply=literal", "--dest=org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus.GetAddress"], { env: privateEnv, timeout: 1_000 }, (error, stdout) => {
          const value = String(stdout ?? "").trim();
          resolve(error === null && value.startsWith("unix:") ? value : undefined);
        });
      });
    }
    if (address === undefined) { await stop(); return undefined; }
    return { address, busAddress, stop };
  } catch {
    await stop();
    return undefined;
  }
}
