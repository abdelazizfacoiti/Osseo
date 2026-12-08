import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimProfileSlot, releaseAllProfileSlots, releaseProfileSlot } from "../background-slots.js";
import { personScreenRefusal } from "../person-screen.js";
import type { OsseoMcpContext } from "../context.js";

const homes: string[] = [];
const home = (): string => { const dir = mkdtempSync(path.join(os.tmpdir(), "osseo-slots-")); homes.push(dir); return dir; };
afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("background profile slots", () => {
  it("gives the first session slot 1, again on a repeat claim, and the next session slot 2", () => {
    const dir = home();
    expect(claimProfileSlot(dir, "a")).toBe(1);
    expect(claimProfileSlot(dir, "a")).toBe(1);
    expect(claimProfileSlot(dir, "b")).toBe(2);
  });

  it("frees a slot on release so the next session logs in with the same profile", () => {
    const dir = home();
    expect(claimProfileSlot(dir, "a")).toBe(1);
    releaseProfileSlot(dir, "a", 1);
    expect(claimProfileSlot(dir, "c")).toBe(1);
  });

  it("does not release another session's slot", () => {
    const dir = home();
    claimProfileSlot(dir, "a");
    releaseProfileSlot(dir, "b", 1);
    releaseAllProfileSlots(dir, "b");
    expect(readFileSync(path.join(dir, "run", "background-slots", "1.lock"), "utf8")).toContain(" a");
  });

  it("takes over a slot whose process is gone", () => {
    const dir = home();
    claimProfileSlot(dir, "x");
    writeFileSync(path.join(dir, "run", "background-slots", "1.lock"), "999999 old\n");
    expect(claimProfileSlot(dir, "a", (pid) => pid !== 999999)).toBe(1);
    expect(existsSync(path.join(dir, "run", "background-slots", "2.lock"))).toBe(false);
  });
});

describe("windows on the person's screen", () => {
  const context = (placement: "background" | "foreground"): OsseoMcpContext => ({
    placementInfo: () => ({ placement, display: ":90" }),
    personScreenWindows: async () => [{ windowId: "0x028004b6", title: "Dashboard — Mozilla Firefox" }]
  }) as unknown as OsseoMcpContext;

  it("refuses a window id from the person's screen in background, in hex or decimal", async () => {
    const hex = await personScreenRefusal(context("background"), "see", "0x028004b6");
    const decimal = await personScreenRefusal(context("background"), "see", String(0x028004b6));
    expect(hex?.error?.code).toBe("window_on_person_screen");
    expect(decimal?.error?.code).toBe("window_on_person_screen");
    expect(hex?.observations.join(" ")).toMatch(/status \{ placement: "foreground" \}/);
  });

  it("says nothing in foreground or for an unknown id", async () => {
    expect(await personScreenRefusal(context("foreground"), "see", "0x028004b6")).toBeUndefined();
    expect(await personScreenRefusal(context("background"), "see", "0x1")).toBeUndefined();
  });
});
