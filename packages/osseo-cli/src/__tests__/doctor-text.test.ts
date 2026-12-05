import { describe, expect, it } from "vitest";
import { doctorText } from "../doctor-text.js";

const healthy = { version: "1.0.0", checks: { node: true, mcpHandshake: true, codexConfig: false }, config: "valid", desktopPlatform: { control: "full", session: "x11" }, desktopDependencies: [{ name: "xdotool", required: true, installed: true, impact: "clicks" }] };

describe("doctor in words", () => {
  it("says ready, and does not call a missing Codex a problem", () => {
    const text = doctorText(healthy);
    expect(text).toContain("Ready.");
    expect(text).not.toContain("FIX");
  });

  it("shows the limits of a working platform as notes", () => {
    expect(doctorText({ ...healthy, desktopPlatform: { control: "full", session: "native-windows", guidance: ["UAC prompts cannot be automated."] } })).toContain("Note: UAC prompts cannot be automated.");
  });

  it("names what to fix and how", () => {
    const text = doctorText({ ...healthy, checks: { mcpHandshake: false }, desktopDependencies: [{ name: "scrot", required: true, installed: false, impact: "screenshots" }] });
    expect(text).toContain("failed: the server answers");
    expect(text).toContain("scrot (screenshots). Run: osseo setup deps --apply");
    expect(text).toContain("Fix the lines marked FIX");
  });
});
