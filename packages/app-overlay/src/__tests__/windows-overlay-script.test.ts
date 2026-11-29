import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WINDOWS_OVERLAY_SCRIPT } from "../windows-overlay-script.js";

const SOURCE = readFileSync(new URL("../windows-overlay-script.ts", import.meta.url), "utf8");
const pwsh = ["pwsh", "powershell"].find((name) => spawnSync(name, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status === 0);

describe("windows-overlay-script", () => {
  it("is ASCII in the TypeScript source, so the file encoding cannot change the embedded code", () => {
    expect(/^[\x00-\x7F]*$/u.test(SOURCE)).toBe(true);
  });

  it("holds the real-press guard, the protocol commands and the Win32 bindings it needs", () => {
    for (const needle of [
      "SetWindowsHookExW",
      "ReadInt32($lParam, 12)",
      "PreviewMouseLeftButtonDown",
      "PreviewMouseLeftButtonUp",
      "SHAppBarMessage",
      "Invoke-OvRunCommand",
      "wpf-windows",
      "emergency_hide",
      "emergency_hidden",
      "renderer_token_invalid",
      "overlay_input_guard_unavailable"
    ]) {
      expect(WINDOWS_OVERLAY_SCRIPT, needle).toContain(needle);
    }
  });

  it("reads JSON arrays as any IList: JavaScriptSerializer returns ArrayList for Dictionary<string, object>, so an object[]-only check left every card without a body", () => {
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("-isnot [System.Collections.IList]");
    expect(WINDOWS_OVERLAY_SCRIPT).not.toContain("-is [object[]]");
  });

  it("compiles nothing at run time, so no DLL is written: the Win32 bindings come from NATIVE_PS in memory", () => {
    expect(WINDOWS_OVERLAY_SCRIPT).not.toMatch(/Add-Type\s+-TypeDefinition/i);
    expect(WINDOWS_OVERLAY_SCRIPT).not.toMatch(/-MemberDefinition/i);
    expect(WINDOWS_OVERLAY_SCRIPT).not.toMatch(/Add-Type\s+-Namespace/i);
    expect(WINDOWS_OVERLAY_SCRIPT).not.toMatch(/-Language\s+CSharp/i);
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("DefineDynamicAssembly");
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("Initialize-AhNative");
  });

  it("cannot break its template literal: no backtick, no dollar-brace, CRLF line endings only", () => {
    expect(WINDOWS_OVERLAY_SCRIPT).not.toContain("`");
    expect(WINDOWS_OVERLAY_SCRIPT).not.toContain("${");
    expect(WINDOWS_OVERLAY_SCRIPT).not.toMatch(/[^\r]\n/);
  });

  it.skipIf(pwsh === undefined)("parses as PowerShell with no compile step", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "osseo-win-overlay-parse-"));
    try {
      const file = path.join(dir, "overlay.ps1");
      writeFileSync(file, WINDOWS_OVERLAY_SCRIPT, "utf8");
      const script = `$e=$null; $t=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}',[ref]$t,[ref]$e); if ($e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 }`;
      expect(spawnSync(pwsh!, ["-NoProfile", "-Command", script], { encoding: "utf8" }).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("windows-overlay-script button handlers", () => {
  // The bodies of every script block that is turned into a closure.
  function closureBodies(script: string): string[] {
    const bodies: string[] = [];
    let end = script.indexOf("}).GetNewClosure())");
    while (end >= 0) {
      const start = script.lastIndexOf("(({", end);
      bodies.push(script.slice(start, end));
      end = script.indexOf("}).GetNewClosure())", end + 1);
    }
    return bodies;
  }

  it("never read script scope or call a script function by name: a closure has its own scope, so every press was refused", () => {
    const bodies = closureBodies(WINDOWS_OVERLAY_SCRIPT);
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const body of bodies) {
      expect(body).not.toContain("$script:");
      expect(body).not.toMatch(/(^|[;{\r\n]\s*)[A-Z][a-z]+-Ov[A-Za-z]+/m);
    }
  });

  it("still requires a real press and release, through the table the hook writes", () => {
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("$script:PressGuard.DownReal = $real");
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("$press.Down = [bool]$guard.DownReal");
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("if ($downReal -and $upReal)");
    expect(WINDOWS_OVERLAY_SCRIPT).not.toContain("$script:LastDownReal");
  });

  it("draws the edge frame and the ring as click-through marks, and gives dismissible cards a close button", () => {
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("function Invoke-OvShowMark");
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("Set-OvWindowFlags $window $false");
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("[char]0x00D7");
    expect(WINDOWS_OVERLAY_SCRIPT).not.toContain("ScrollBarVisibility]::Auto");
  });
});

describe("windows-overlay-script ignored presses", () => {
  it("tells the person why the press was ignored and how to approve or stop from a terminal", () => {
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("& $refuse $card");
    expect(WINDOWS_OVERLAY_SCRIPT).toContain("function Show-OvRefusal");
    for (const command of ["osseo confirmations", "osseo confirm or deny", "osseo agent stop"]) expect(WINDOWS_OVERLAY_SCRIPT).toContain(command);
    // The note is only shown after the real-press check has failed; it publishes no event.
    const note = WINDOWS_OVERLAY_SCRIPT.slice(WINDOWS_OVERLAY_SCRIPT.indexOf("function Show-OvRefusal"), WINDOWS_OVERLAY_SCRIPT.indexOf("function Add-OvButton"));
    expect(note).not.toContain("Publish-OvEvent");
  });
});

describe("windows-overlay-script marks and screenshots", () => {
  it("leaves marks out of screenshots, and only marks: cards stay visible to screen recordings", () => {
    expect(WINDOWS_OVERLAY_SCRIPT.match(/SetWindowDisplayAffinity\(/g)).toHaveLength(1);
    const mark = WINDOWS_OVERLAY_SCRIPT.slice(WINDOWS_OVERLAY_SCRIPT.indexOf("function New-OvMarkWindow"), WINDOWS_OVERLAY_SCRIPT.indexOf("function Remove-OvMark"));
    expect(mark).toContain("SetWindowDisplayAffinity((Get-OvWindowHandle $window), [uint32]0x11)");
  });
});
