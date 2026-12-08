import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppOpenResult, RuntimePolicy } from "@osseo/core";
import { openLinuxApp } from "./apps.js";
import { focusLinuxWindow, listLinuxWindows } from "./desktop.js";
import type { LinuxLookupContext } from "./dependencies.js";

/*
 * Opening an app on a background display. Two things differ from the person's screen:
 *
 * - A browser that is already running on the person's screen would take the request and open the window there
 *   (Firefox and Chrome hand a second start to the running copy). Browsers therefore start as their own instance
 *   with a profile kept for the background display. A snap browser can only use folders under ~/snap/<name>.
 * - The background display has no window manager, so nothing gives a new window the keyboard. The new window is
 *   focused here, as a window manager would on the person's screen.
 */

const FIREFOX = /(^|\/)(firefox|firefox-esr|librewolf|waterfox)(\.sh)?$/i;
const CHROMIUM = /(^|\/)(google-chrome(-stable|-beta|-unstable)?|chromium(-browser)?|brave(-browser)?|microsoft-edge(-stable)?|vivaldi(-stable)?|chrome)$/i;

export function backgroundBrowserArgs(command: string, profileName: string, osseoDir: string, home = os.homedir()): string[] {
  const name = path.basename(command);
  const snap = command.startsWith("/snap/");
  const profile = snap ? path.join(home, "snap", name, "common", "osseo", profileName) : path.join(osseoDir, "browser", "profiles", `${profileName}-${name}`);
  if (FIREFOX.test(command)) return ["--new-instance", "--profile", profile];
  if (CHROMIUM.test(command)) return [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--force-renderer-accessibility"];
  return [];
}

export async function openLinuxAppInBackground(
  input: { appName: string },
  policy: RuntimePolicy,
  context: LinuxLookupContext & { osseoDir?: string },
  profileName: string,
  options: { waitMs?: number } = {}
): Promise<AppOpenResult> {
  const before = new Set(((await listLinuxWindows({}, context).catch(() => undefined))?.windows ?? []).map((window) => window.windowId));
  const osseoDir = context.osseoDir ?? path.join(os.homedir(), ".osseo");
  const opened = await openLinuxApp(input, policy, context, (command) => {
    const args = backgroundBrowserArgs(command, profileName, osseoDir);
    // The profile folder must exist before the browser starts with it.
    const profile = args.find((arg) => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length) ?? (args[0] === "--new-instance" ? args[2] : undefined);
    if (profile !== undefined) { try { mkdirSync(profile, { recursive: true, mode: 0o700 }); } catch { /* The browser reports it. */ } }
    return args;
  });
  if (!opened.opened) return opened;
  // Give the app's first real window the keyboard, as a window manager would.
  const deadline = Date.now() + (options.waitMs ?? 10_000);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const windows = (await listLinuxWindows({}, context).catch(() => undefined))?.windows ?? [];
    const fresh = windows.find((window) => !before.has(window.windowId) && (window.bounds?.width ?? 0) > 50 && (window.bounds?.height ?? 0) > 50);
    if (fresh !== undefined) {
      await focusLinuxWindow({ windowId: fresh.windowId }, context).catch(() => undefined);
      return { ...opened, reason: `${opened.reason} Its window opened on the background display and has the keyboard.` };
    }
  }
  return { ...opened, reason: `${opened.reason} No window appeared on the background display within ${Math.round((options.waitMs ?? 10_000) / 1000)} s.` };
}
