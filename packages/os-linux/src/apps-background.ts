import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppOpenResult, RuntimePolicy } from "@osseo/core";
import { openLinuxApp } from "./apps.js";
import { focusLinuxWindow, listLinuxWindows } from "./desktop.js";
import type { LinuxLookupContext } from "./dependencies.js";
import { CHROME_NO_UPDATE_BUBBLE } from "./browser-session.js";

/*
 * Opening an app on a background display. Two things differ from the person's screen:
 *
 * - A browser that is already running on the person's screen would take the request and open the window there
 *   (Firefox and Chrome hand a second start to the running copy). Browsers therefore start as their own instance
 *   with a profile kept for the background display. A snap browser can only use folders under ~/snap/<name>.
 * - The background display has no window manager, so nothing gives a new window the keyboard. The new window is
 *   focused here, as a window manager would on the person's screen.
 * - Snap apps (Firefox and Blender on Ubuntu) start only through `snap run`, which asks systemd on the session bus to
 *   track the process; the background display's private session bus has no systemd, and snap refuses ("cannot track
 *   application process"). Snap apps get the person's session bus and keep the private accessibility bus.
 * - Xephyr has no Vulkan: Blender's default GPU backend crashes there, its OpenGL backend works.
 */

const FIREFOX = /(^|\/)(firefox|firefox-esr|librewolf|waterfox)(\.sh)?$/i;
const CHROMIUM = /(^|\/)(google-chrome(-stable|-beta|-unstable)?|chromium(-browser)?|brave(-browser)?|microsoft-edge(-stable)?|vivaldi(-stable)?|chrome)$/i;

const BLENDER = /(^|\/)blender$/i;

/** Whether a command runs through snap (a /snap/bin entry, or a link to the snap launcher). */
export function isSnapCommand(command: string): boolean {
  if (command.startsWith("/snap/")) return true;
  try { return realpathSync(command).endsWith("/usr/bin/snap"); } catch { return false; }
}

/**
 * Chrome on the display's private session bus waits 25 s (the D-Bus call timeout) for a service that bus does not
 * have, before its first page loads (0.4 s without a session bus, measured). It finds the accessibility bus through
 * AT_SPI_BUS_ADDRESS, so it needs no session bus; "disabled:" keeps it off the person's bus as well.
 */
/**
 * The background display has no window manager: Chrome would open at its own default size in the middle and leave
 * most of the agent's desktop (and its tile in the viewer) empty. It fills the display instead.
 */
export function chromeWindowArgs(width = 1280, height = 800): string[] {
  return ["--window-position=0,0", `--window-size=${width},${height}`];
}

export function chromeBackgroundEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, DBUS_SESSION_BUS_ADDRESS: "disabled:" };
}

/** The environment for an app started on the background display (see the notes above about snap and Chrome). */
export function backgroundAppEnvironment(command: string, env: NodeJS.ProcessEnv, personBus: string | undefined = process.env.DBUS_SESSION_BUS_ADDRESS): NodeJS.ProcessEnv {
  if (CHROMIUM.test(command)) return chromeBackgroundEnvironment(env);
  if (!isSnapCommand(command) || personBus === undefined || personBus === "") return env;
  return { ...env, DBUS_SESSION_BUS_ADDRESS: personBus };
}

/**
 * First-run pages of a fresh Firefox profile (welcome, privacy notice, default-browser question) open tabs that take
 * the focus while the agent works. Osseo's own background profiles skip them. Written once, never over a user.js.
 */
export const FIREFOX_BACKGROUND_PREFS = [
  'user_pref("browser.aboutwelcome.enabled", false);',
  'user_pref("browser.shell.checkDefaultBrowser", false);',
  'user_pref("browser.startup.homepage_override.mstone", "ignore");',
  'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
  'user_pref("datareporting.policy.firstRunURL", "");',
  'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
  'user_pref("trailhead.firstrun.didSeeAboutWelcome", true);',
  'user_pref("browser.startup.page", 0);',
  ""
].join("\n");

function seedFirefoxProfile(profile: string): void {
  const file = path.join(profile, "user.js");
  if (existsSync(file)) return;
  try { writeFileSync(file, FIREFOX_BACKGROUND_PREFS, { mode: 0o600, flag: "wx" }); } catch { /* The browser starts anyway. */ }
}

export function backgroundBrowserArgs(command: string, profileName: string, osseoDir: string, home = os.homedir()): string[] {
  if (BLENDER.test(command)) return ["--gpu-backend", "opengl"];
  // Text editors restore the person's last session (their open files) on start: run a fresh instance instead.
  if (/(?:^|\/)(?:gnome-text-editor|gedit)$/.test(command)) return ["--standalone"];
  const name = path.basename(command);
  const snap = command.startsWith("/snap/");
  const profile = snap ? path.join(home, "snap", name, "common", "osseo", profileName) : path.join(osseoDir, "browser", "profiles", `${profileName}-${name}`);
  if (FIREFOX.test(command)) return ["--new-instance", "--profile", profile];
  if (CHROMIUM.test(command)) return [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--force-renderer-accessibility", ...chromeWindowArgs(), CHROME_NO_UPDATE_BUBBLE];
  return [];
}

export async function openLinuxAppInBackground(
  input: { appName: string; files?: string[] },
  policy: RuntimePolicy,
  context: LinuxLookupContext & { osseoDir?: string },
  profileName: string,
  options: { waitMs?: number } = {}
): Promise<AppOpenResult> {
  const before = new Set(((await listLinuxWindows({}, context).catch(() => undefined))?.windows ?? []).map((window) => window.windowId));
  const osseoDir = context.osseoDir ?? path.join(os.homedir(), ".osseo");
  // Watch the started process: if it ends before showing a window, say how, with the end of what it printed.
  let child: ChildProcess | undefined;
  let ended: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let errors = "";
  const opened = await openLinuxApp(input, policy, context, {
    args: (command) => {
      const args = backgroundBrowserArgs(command, profileName, osseoDir);
      // The profile folder must exist before the browser starts with it.
      const profile = args.find((arg) => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length) ?? (args[0] === "--new-instance" ? args[2] : undefined);
      if (profile !== undefined) { try { mkdirSync(profile, { recursive: true, mode: 0o700 }); } catch { /* The browser reports it. */ } }
      if (profile !== undefined && FIREFOX.test(command)) seedFirefoxProfile(profile);
      return args;
    },
    env: (command, env) => backgroundAppEnvironment(command, env),
    onSpawn: (started) => {
      child = started;
      started.once("exit", (code, signal) => { ended = { code, signal }; });
      started.stderr?.on("data", (chunk: Buffer) => { if (errors.length < 4_000) errors += chunk.toString("utf8"); });
    }
  });
  const quiet = (): void => { child?.stderr?.removeAllListeners("data"); child?.stderr?.destroy(); };
  if (!opened.opened) { quiet(); return opened; }
  // Give the app's first real window the keyboard, as a window manager would.
  const waitMs = options.waitMs ?? 15_000;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const windows = (await listLinuxWindows({}, context).catch(() => undefined))?.windows ?? [];
    const fresh = windows.find((window) => !before.has(window.windowId) && (window.bounds?.width ?? 0) > 50 && (window.bounds?.height ?? 0) > 50);
    if (fresh !== undefined) {
      quiet();
      await focusLinuxWindow({ windowId: fresh.windowId }, context).catch(() => undefined);
      return { ...opened, reason: `${opened.reason} Its window opened on the background display and has the keyboard.` };
    }
    // Ended without a window: a launcher that handed off (exit 0) or a failure. Short grace for a last window.
    if (ended !== undefined && Date.now() < deadline - 1_000) await new Promise((resolve) => setTimeout(resolve, 750));
    if (ended !== undefined) break;
  }
  quiet();
  const said = errors.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !/^(Gtk-Message|WARNING: Glycin)/.test(line)).slice(-3).join(" | ").slice(0, 400);
  if (ended !== undefined) {
    const how = ended.signal !== null ? `was killed by ${ended.signal}` : `exited with code ${ended.code}`;
    const handoff = ended.code === 0 ? " It may have handed the start to a copy already running on the person's screen." : "";
    return { ...opened, opened: false, reason: `${opened.reason} It ${how} before any window appeared on the background display.${handoff}${said === "" ? "" : ` It said: ${said}`}` };
  }
  return { ...opened, reason: `${opened.reason} It is still starting: no window on the background display after ${Math.round(waitMs / 1000)} s. Call wait { window: "<title>" } before acting.` };
}
