import { describe, expect, it } from "vitest";
import { openAndRaise, type RaiseDesktop } from "../raise-opened.js";

const win = (windowId: string, appName: string, pid = 1) => ({ windowId, appName, pid });

function desktop(lists: Array<ReturnType<typeof win>[]>, supported = true): RaiseDesktop & { focused: string[] } {
  const focused: string[] = [];
  let at = 0;
  return {
    focused,
    listWindows: async () => ({ supported, backend: "t", truncated: false, reason: "", windows: lists[Math.min(at++, lists.length - 1)]! }),
    focusWindow: async ({ windowId }: { windowId?: string }) => { focused.push(windowId!); return { supported: true, backend: "t", focused: true, window: { windowId: windowId! }, reason: "" }; }
  };
}
const opened = async () => ({ opened: true, appId: "notepad", pid: 99, strategy: "cli_or_script" as const, reason: "Started." });
const fast = { sleep: async () => undefined, waitMs: 100, now: (() => { let t = 0; return () => (t += 10); })() };

describe("openAndRaise", () => {
  it("brings the launched app's new window forward, also when the window belongs to another process id", async () => {
    const d = desktop([[win("1", "powershell")], [win("1", "powershell")], [win("1", "powershell"), win("2", "Notepad", 1234)]]);
    const result = await openAndRaise(d, "notepad", opened, fast);
    expect(d.focused).toEqual(["2"]);
    expect(result.reason).toContain("in front");
  });

  it("leaves other programs' new windows and already open windows alone", async () => {
    const d = desktop([[win("1", "Notepad")], [win("1", "Notepad"), win("3", "update-popup")]]);
    expect((await openAndRaise(d, "notepad", opened, { ...fast, now: (() => { let t = 0; return () => (t += 30); })() })).reason).toBe("Started.");
    expect(d.focused).toEqual([]);
  });

  it("returns at once when the launch failed or windows cannot be listed", async () => {
    const failed = desktop([[]]);
    await openAndRaise(failed, "nope", async () => ({ opened: false, appId: "nope", strategy: "guide_only" as const, reason: "no" }), fast);
    const blocked = desktop([[]], false);
    await openAndRaise(blocked, "notepad", opened, fast);
    expect([...failed.focused, ...blocked.focused]).toEqual([]);
  });
});
