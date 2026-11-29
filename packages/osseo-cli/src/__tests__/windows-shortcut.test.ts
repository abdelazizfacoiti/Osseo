import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shortcutCommand } from "../shortcut.js";
import { windowsShortcutCommand, WINDOWS_DEFAULT_BINDING, type WindowsShortcutDeps } from "../windows-shortcut.js";

function fake(existing?: Record<string, string>) {
  const calls: Array<{ script: string; env: Record<string, string> }> = [];
  const deps: WindowsShortcutDeps = {
    env: { APPDATA: path.join(os.tmpdir(), "osseo-shortcut-test-appdata") }, cliEntry: "/opt/osseo/cli it's.js", node: "/usr/bin/node",
    exists: (file) => (file.endsWith(".lnk") ? existing !== undefined : true),
    powershell: async (script, env) => { calls.push({ script, env }); return { status: 0, stdout: JSON.stringify(existing ?? {}), stderr: "" }; }
  };
  return { calls, deps };
}

describe("windows stop shortcut", () => {
  it("previews without running anything", async () => {
    const f = fake();
    const result = await windowsShortcutCommand("install", { apply: false }, f.deps);
    expect(result).toMatchObject({ ok: true, data: { applied: false, binding: WINDOWS_DEFAULT_BINDING } });
    expect(f.calls).toEqual([]);
  });

  it("passes every value through the environment, never inside the script", async () => {
    const f = fake();
    expect((await windowsShortcutCommand("install", { apply: true }, f.deps)).ok).toBe(true);
    const [call] = f.calls;
    expect(call!.script).not.toContain("cli it");
    expect(call!.env.OSSEO_ARGS).toBe(`"/opt/osseo/cli it's.js" agent stop --reason shortcut`);
    expect(call!.env.OSSEO_HOTKEY).toBe(WINDOWS_DEFAULT_BINDING);
  });

  it("refuses a bad key combination and a shortcut it did not write", async () => {
    for (const binding of ["X", "Shift+X", "Ctrl+Escape", "Ctrl+Alt+Shift+X; calc"]) {
      expect((await windowsShortcutCommand("install", { apply: true, binding }, fake().deps)).ok).toBe(false);
    }
    const other = fake({ description: "Something else" });
    expect((await windowsShortcutCommand("install", { apply: true }, other.deps)).error).toContain("binding_conflict");
    expect((await windowsShortcutCommand("remove", { apply: true }, other.deps)).error).toContain("binding_conflict");
  });

  it("is what osseo shortcut uses on Windows", async () => {
    const f = fake();
    const result = await shortcutCommand(["install"], "/home/x", { platform: "win32", windows: f.deps });
    expect(result).toMatchObject({ ok: true, data: { binding: WINDOWS_DEFAULT_BINDING } });
  });
});
