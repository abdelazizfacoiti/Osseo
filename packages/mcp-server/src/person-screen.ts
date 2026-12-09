import { toolFailure } from "@osseo/core";
import type { ToolResult } from "@osseo/core";
import type { OsseoMcpContext } from "./context.js";

export const ON_PERSON_SCREEN_CODE = "window_on_person_screen";

function sameWindowId(a: string, b: string): boolean {
  const number = (value: string): number => (/^0x[0-9a-f]+$/i.test(value) ? Number.parseInt(value, 16) : /^\d+$/.test(value) ? Number(value) : Number.NaN);
  const left = number(a.trim());
  return Number.isFinite(left) ? left === number(b.trim()) : a.trim() === b.trim();
}

/**
 * In background placement, a window id the agent asks for may belong to the person's own screen, which this session
 * cannot reach. Answers a refusal that says so, and what to do instead; undefined when the id is not there either.
 */
export async function personScreenRefusal(context: OsseoMcpContext, tool: string, windowId: string | undefined): Promise<ToolResult | undefined> {
  if (windowId === undefined || context.placementInfo?.().placement !== "background" || context.personScreenWindows === undefined) return undefined;
  const windows = await context.personScreenWindows().catch(() => []);
  const match = windows.find((window) => sameWindowId(window.windowId, windowId));
  if (match === undefined) return undefined;
  const message = `Window ${windowId}${match.title === undefined ? "" : ` (${match.title.slice(0, 80)})`} is on the person's screen; this session works in the background and cannot reach it.`;
  return toolFailure({
    tool,
    riskLevel: "medium",
    error: { code: ON_PERSON_SCREEN_CODE, message },
    observations: [
      "No action was executed.",
      message,
      "Open the app or site here with open (it starts on this session's background display), or, if the person agrees, call status { placement: \"foreground\" } to work on their screen."
    ]
  });
}
