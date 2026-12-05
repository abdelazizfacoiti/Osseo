import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyPath, getDefaultPolicy, isOsseoControlWindowTitle, resolveAllowedWriteRoots } from "../index.js";

const homeDir = "/home/tester";
const cwd = "/workspace";

describe("path policy", () => {
  it("expands configured write roots from policy and config context", () => {
    const roots = resolveAllowedWriteRoots(getDefaultPolicy(), {
      homeDir,
      cwd,
      osseoDir: "/tmp/osseo"
    });

    expect(roots).toContain(homeDir);
    expect(roots).toContain("/tmp");
  });

  it("allows writes inside configured write roots", () => {
    const result = classifyPath("~/Desktop/osseo-output/result.txt", getDefaultPolicy(), {
      homeDir,
      cwd,
      access: "write"
    });

    expect(result.riskLevel).toBe("medium");
    expect(result.isAllowedWriteRoot).toBe(true);
    expect(result.matchedRules).toContain("path.write.allowed_root");
  });

  it("detects protected home and credential paths", () => {
    const homeResult = classifyPath("~/notes.txt", getDefaultPolicy(), { homeDir, cwd, access: "read" });
    const sshResult = classifyPath("~/.ssh/id_rsa", getDefaultPolicy(), { homeDir, cwd, access: "read" });

    expect(homeResult.isProtectedPath).toBe(true);
    expect(homeResult.protectionKind).toBe("home");
    expect(sshResult.riskLevel).toBe("blocked");
    expect(sshResult.protectionKind).toBe("credential");
  });

  it("blocks protected browser profile and system paths", () => {
    const browserResult = classifyPath("~/.config/google-chrome/Default/Cookies", getDefaultPolicy(), {
      homeDir,
      cwd,
      access: "read"
    });
    const systemResult = classifyPath("/etc/passwd", getDefaultPolicy(), { homeDir, cwd, access: "write" });

    expect(browserResult.riskLevel).toBe("blocked");
    expect(browserResult.protectionKind).toBe("browser_profile");
    expect(systemResult.riskLevel).toBe("blocked");
    expect(systemResult.protectionKind).toBe("system");
  });

  it("marks writes outside allowed roots as high-risk", () => {
    const result = classifyPath("/mnt/outside.txt", getDefaultPolicy(), { homeDir, cwd, access: "write" });

    expect(result.riskLevel).toBe("high");
    expect(result.isAllowedWriteRoot).toBe(false);
    expect(result.matchedRules).toContain("path.write.outside_allowed_roots");
  });

  it("keeps the control panel's token unreadable and its window out of reach", () => {
    const osseoDir = "/home/tester/.osseo";
    expect(classifyPath(`${osseoDir}/run/panel/token.json`, getDefaultPolicy(), { homeDir, cwd, osseoDir, access: "read" }).riskLevel).toBe("blocked");
    // Windows: backslashes, another case, a forward slash.
    const win = { homeDir: "C:\\Users\\p", cwd: "C:\\Users\\p", osseoDir: "C:\\Users\\p\\.osseo", access: "read" as const, platform: "win32" as const };
    for (const file of ["C:\\Users\\p\\.osseo\\run\\panel\\token.json", "c:\\users\\P\\.OSSEO\\run\\Panel\\token.json", "C:/Users/p/.osseo/run/panel/token.json"]) {
      expect(classifyPath(file, getDefaultPolicy(), win).riskLevel, file).toBe("blocked");
    }
    expect(classifyPath(`${osseoDir}/run/activity.json`, getDefaultPolicy(), { homeDir, cwd, osseoDir, access: "read" }).riskLevel).not.toBe("blocked");
    expect(isOsseoControlWindowTitle("Osseo control panel — Mozilla Firefox")).toBe(true);
    expect(isOsseoControlWindowTitle("Calculator")).toBe(false);
  });
});
