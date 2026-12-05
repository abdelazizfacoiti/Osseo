import { describe, expect, it } from "vitest";
import { WINDOWS_TRAY_SCRIPT } from "../windows-tray-script.js";

describe("windows tray script", () => {
  it("acts only on a real press, and never through a closure that cannot see the hook's flags", () => {
    expect(WINDOWS_TRAY_SCRIPT).not.toContain("GetNewClosure");
    expect(WINDOWS_TRAY_SCRIPT).toContain("if ($real) { Invoke-TrayAction ([string]$sender.Tag) }");
    expect(WINDOWS_TRAY_SCRIPT).toContain("$script:PressGuard.DownReal = $real");
    expect(WINDOWS_TRAY_SCRIPT).toContain("does not start");
    expect(WINDOWS_TRAY_SCRIPT.match(/Invoke-TrayAction/g)).toHaveLength(2);
  });

  it("runs only fixed CLI arguments and compiles nothing", () => {
    expect(WINDOWS_TRAY_SCRIPT).toContain("$script:Actions = @{ stop = 'agent stop'; pause = 'agent pause'; resume = 'agent resume --pause'; viewer = 'viewer start'; panel = 'panel' }");
    expect(WINDOWS_TRAY_SCRIPT).not.toMatch(/Add-Type\s+-(TypeDefinition|MemberDefinition)|Invoke-Expression/i);
    expect(WINDOWS_TRAY_SCRIPT).not.toContain("`");
    expect(WINDOWS_TRAY_SCRIPT).not.toContain("${");
  });
});
