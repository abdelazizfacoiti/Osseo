import { mkdtempSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearSessionFlag, evaluateRunStateGate, readRunState, removeSessionRunState, requestPause, requestSessionFlag, sessionRunDirectory } from "../run-state.js";

const homes: string[] = [];
const home = (): string => { const dir = mkdtempSync(path.join(os.tmpdir(), "osseo-srs-")); homes.push(dir); return dir; };
afterEach(() => { for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("one agent's own pause and stop", () => {
  it("holds only that session", async () => {
    const dir = home();
    await requestSessionFlag(dir, "session_a", "pause", "Paused for this agent");
    expect(evaluateRunStateGate(await readRunState(dir, "session_a"))).toMatchObject({ allowed: false, code: "pause_requested", reason: "Paused for this agent" });
    expect(evaluateRunStateGate(await readRunState(dir, "session_b")).allowed).toBe(true);
    expect(evaluateRunStateGate(await readRunState(dir)).allowed).toBe(true);
    await requestSessionFlag(dir, "session_a", "stop", "Stopped for this agent");
    expect(evaluateRunStateGate(await readRunState(dir, "session_a")).code).toBe("emergency_stop_requested");
    await clearSessionFlag(dir, "session_a", "stop");
    await clearSessionFlag(dir, "session_a", "pause");
    expect(evaluateRunStateGate(await readRunState(dir, "session_a")).allowed).toBe(true);
  });

  it("lets the shared flag win and cleans up with the session", async () => {
    const dir = home();
    await requestSessionFlag(dir, "s/../x", "pause", "own");
    await requestPause(dir, "shared");
    expect((await readRunState(dir, "s/../x")).pause.reason).toBe("shared");
    expect(sessionRunDirectory(dir, "s/../x").startsWith(path.join(dir, "run", "sessions"))).toBe(true);
    await removeSessionRunState(dir, "s/../x");
    expect(existsSync(sessionRunDirectory(dir, "s/../x"))).toBe(false);
  });
});
