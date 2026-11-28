import type { OsseoMcpContext } from "./context.js";

/** The code the Windows adapter puts in a result's reason when antivirus refused its helper. */
export const DESKTOP_BLOCKED_CODE = "helper_blocked_by_antivirus";

/** The message from a reason of the form "helper_blocked_by_antivirus: ...", or undefined. */
export function blockedMessage(reason: string | undefined): string | undefined {
  return reason?.startsWith(`${DESKTOP_BLOCKED_CODE}: `) === true ? reason.slice(DESKTOP_BLOCKED_CODE.length + 2) : undefined;
}

/**
 * Why the desktop cannot be used at all, or undefined. Without this, a blocked desktop looks like a machine with
 * no window in front: see fell back to the agent's own page, and actions said there was no active window.
 */
export async function desktopBlocked(context: OsseoMcpContext): Promise<string | undefined> {
  const current = await context.linux.getActiveWindow().catch(() => undefined);
  return current?.supported === false ? blockedMessage(current.reason) : undefined;
}
