import type { AppOpenResult, WindowFocusResult, WindowListResult } from "@osseo/core";

/*
 * Windows opens a new app behind the current window when the program that started it is in the background, which the
 * shared host always is. So after a launch the adapter waits for the app's new window and brings it to the front.
 */

export interface RaiseDesktop {
  listWindows(input: { limit?: number; includeTitles?: boolean }): Promise<WindowListResult>;
  focusWindow(input: { windowId?: string }): Promise<WindowFocusResult>;
}

export interface RaiseOptions {
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const plain = (value: string): string => value.toLowerCase().replace(/\.exe$/, "").replace(/[^a-z0-9]/g, "");

export async function openAndRaise(desktop: RaiseDesktop, appName: string, open: () => Promise<AppOpenResult>, options: RaiseOptions = {}): Promise<AppOpenResult> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const before = await desktop.listWindows({ limit: 200 });
  const result = await open();
  // Without a window list (antivirus refused the helper) there is nothing to wait for.
  if (!result.opened || !before.supported) return result;
  const known = new Set(before.windows.map((window) => window.windowId));
  const names = [appName, result.appId].map(plain).filter((name) => name.length > 2);
  const deadline = now() + (options.waitMs ?? 6_000);
  while (now() < deadline) {
    await sleep(options.pollMs ?? 250);
    const listed = await desktop.listWindows({ limit: 200 });
    if (!listed.supported) return result;
    // Only the new window of the launched app: another program's popup is never brought forward.
    const window = listed.windows.find((item) => !known.has(item.windowId) && ((result.pid !== undefined && item.pid === result.pid) || names.some((name) => plain(item.appName ?? "").includes(name) || name.includes(plain(item.appName ?? "-")))));
    if (window === undefined) continue;
    const focus = await desktop.focusWindow({ windowId: window.windowId });
    return { ...result, reason: `${result.reason} ${focus.focused === true ? "Its window is in front." : "Its window opened but could not be brought to the front."}` };
  }
  return result;
}
