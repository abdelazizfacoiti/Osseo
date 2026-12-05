import { describe, expect, it } from "vitest";
import { WINDOWS_VIEWER_SCRIPT } from "../windows-viewer-script.js";

describe("windows viewer script", () => {
  it("acts only on a real press, through script-scope handlers", () => {
    expect(WINDOWS_VIEWER_SCRIPT).not.toContain("GetNewClosure");
    expect(WINDOWS_VIEWER_SCRIPT).toContain("if ($real) { Invoke-ViewerAction ([string]$sender.Tag) }");
    expect(WINDOWS_VIEWER_SCRIPT).toContain("does not start");
  });

  it("runs only fixed commands, compiles nothing, and reads the frame without locking it", () => {
    expect(WINDOWS_VIEWER_SCRIPT).toContain("$script:Actions = @{ pause = 'agent pause'; resume = 'agent resume --pause'; stop = 'agent stop'; settings = 'panel' }");
    // One agent's own flags when its session is known; the id is checked before it goes on a command line.
    expect(WINDOWS_VIEWER_SCRIPT).toContain("$script:AgentActions = @{ pause = 'agent pause --session '; resume = 'agent resume --session '; stop = 'agent stop --session ' }");
    expect(WINDOWS_VIEWER_SCRIPT).toContain("$id -match '^[A-Za-z0-9._:-]{1,120}$'");
    expect(WINDOWS_VIEWER_SCRIPT).toContain("(Read-SharedBytes $script:Frame)");
    // Every read shares delete, so the server can always replace or remove what the viewer is looking at.
    expect(WINDOWS_VIEWER_SCRIPT).toContain("'ReadWrite, Delete'");
    expect(WINDOWS_VIEWER_SCRIPT).not.toMatch(/ReadAll(Text|Bytes)/);
    expect(WINDOWS_VIEWER_SCRIPT).not.toMatch(/Add-Type\s+-(TypeDefinition|MemberDefinition)|Invoke-Expression/i);
    expect(WINDOWS_VIEWER_SCRIPT).not.toContain("`");
    expect(WINDOWS_VIEWER_SCRIPT).not.toContain("${");
  });
});
