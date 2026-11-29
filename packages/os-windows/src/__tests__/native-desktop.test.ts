import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createWindowsTransport, encodePng, shrinkBgra } from "../native-desktop.js";
import { HELPER_SCRIPT } from "../helper-script.js";

describe("native Windows desktop", () => {
  it("writes a valid PNG with the right size and colours", () => {
    // Two pixels, BGRA: pure blue, then pure red.
    const png = encodePng(Buffer.from([255, 0, 0, 255, 0, 0, 255, 255]), 2, 1);
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([2, 1]);
    const idat = png.indexOf("IDAT");
    const raw = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
    expect([...raw]).toEqual([0, 0, 0, 255, 255, 0, 0]);
  });

  it("shrinks by averaging", () => {
    const four = Buffer.from([0, 0, 0, 255, 100, 100, 100, 255, 0, 0, 0, 255, 100, 100, 100, 255]);
    expect([...shrinkBgra(four, 2, 2, 1, 1)]).toEqual([50, 50, 50, 255]);
  });

  it("sends everything to the helper off Windows, and only the rest of it on Windows", async () => {
    const asked: string[] = [];
    const helper = { request: async <T>(method: string) => { asked.push(method); return {} as T; }, close: () => undefined };
    await createWindowsTransport(helper, { platform: "linux" }).request("screenshot");
    await createWindowsTransport(helper, { platform: "win32" }).request("uia.tree");
    await createWindowsTransport(helper, { platform: "win32" }).request("ocr");
    expect(asked).toEqual(["screenshot", "uia.tree", "ocr"]);
  });

  it("leaves no screen capture in the PowerShell helper", () => {
    expect(HELPER_SCRIPT).not.toMatch(/CopyFromScreen|Get-ScreenshotResult/);
  });
});
