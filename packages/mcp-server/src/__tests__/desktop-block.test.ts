import { describe, expect, it } from "vitest";
import type { OsseoMcpContext } from "../context.js";
import { blockedMessage, desktopBlocked } from "../desktop-block.js";

const context = (reply: unknown) => ({ linux: { getActiveWindow: async () => reply } }) as unknown as OsseoMcpContext;

describe("desktopBlocked", () => {
  it("gives the antivirus message from the adapter's reason", async () => {
    expect(await desktopBlocked(context({ supported: false, reason: "helper_blocked_by_antivirus: Antivirus blocked it." }))).toBe("Antivirus blocked it.");
  });

  it("is quiet for a headless machine, an empty desktop, another helper failure and a working desktop", async () => {
    for (const reply of [{ supported: false, reason: "no display" }, { supported: true, reason: "No window is in front." }, { supported: false, reason: "helper_exited: code 1" }, { supported: true, activeWindow: { windowId: "1" } }]) {
      expect(await desktopBlocked(context(reply))).toBeUndefined();
    }
    expect(blockedMessage(undefined)).toBeUndefined();
  });
});
