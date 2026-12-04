import { mkdtempSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearSessionFlag, evaluateRunStateGate, laneParent, laneSessionId, readRunState, removeSessionRunState, requestPause, requestSessionFlag, sessionRunDirectory } from "../run-state.js";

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

  it("a lane halts with its session, and a lane's own pause holds only that lane", async () => {
    const dir = home();
    const lane = laneSessionId("session_a", 2);
    expect(laneParent(lane)).toBe("session_a");
    expect(laneParent("session_a")).toBeUndefined();
    await requestSessionFlag(dir, "session_a", "stop", "Stopped this agent");
    expect(evaluateRunStateGate(await readRunState(dir, lane)).code).toBe("emergency_stop_requested");
    await clearSessionFlag(dir, "session_a", "stop");
    await requestSessionFlag(dir, lane, "pause", "Paused lane 2");
    expect(evaluateRunStateGate(await readRunState(dir, lane)).code).toBe("pause_requested");
    expect(evaluateRunStateGate(await readRunState(dir, "session_a")).allowed).toBe(true);
  });
});
