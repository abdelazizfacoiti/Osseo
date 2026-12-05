import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyAlwaysAllow, auditPolicySource, decidePolicy, invalidatePolicyCache, loadPolicy, setManagedPolicyFileForTests, type PolicyClassification } from "../policy-file.js";

let home = "";
let admin = "";
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "osseo-managed-"));
  admin = path.join(home, "admin.toml");
  setManagedPolicyFileForTests(admin);
  invalidatePolicyCache();
});
afterEach(async () => { setManagedPolicyFileForTests(undefined); await rm(home, { recursive: true, force: true }); });

const rule = (action: string, decision: string, extra = ""): string => `[[rule]]\naction = "${action}"\ndecision = "${decision}"\n${extra}`;
const send: PolicyClassification = { riskLevel: "medium", stateChanging: true, communicative: true, actionType: "communication_send" };
async function decide(app = "Slack") {
  const loaded = await loadPolicy(home);
  return decidePolicy(loaded.rules, { tool: "desktop.click", input: {}, target: { app }, classification: send });
}

describe("the administrator's policy", () => {
  it("wins over a person's allow, and reports where it came from", async () => {
    await writeFile(path.join(home, "policy.toml"), rule("send", "allow"));
    expect((await decide()).decision).toBe("allow");
    await writeFile(admin, rule("send", "ask", 'app = "Slack"\n'));
    const outcome = await decide();
    expect(outcome).toMatchObject({ decision: "ask", managed: true });
    expect(auditPolicySource(outcome)).toBe("managed_rule:1");
    // Another app is not covered, so the person's rule still decides there.
    expect((await decide("Signal")).decision).toBe("allow");
  });

  it("never loosens: a person's never stays above the administrator's ask", async () => {
    await writeFile(path.join(home, "policy.toml"), rule("send", "never"));
    await writeFile(admin, rule("send", "ask"));
    const outcome = await decide();
    expect(outcome.decision).toBe("never");
    expect(outcome.managed).toBeUndefined();
  });

  it("fails closed: an allow rule or a broken file refuses, and keeps the last good rules when there were some", async () => {
    await writeFile(admin, rule("send", "allow"));
    expect(await decide()).toMatchObject({ decision: "never", managed: true });
    expect((await loadPolicy(home)).managed?.error?.message).toMatch(/only be ask or never/);
    await writeFile(admin, rule("send", "ask"));
    expect((await decide()).decision).toBe("ask");
    await writeFile(admin, "not toml at all");
    expect((await decide()).decision).toBe("ask");
  });

  it("does not let Always allow here write a rule the administrator would override", async () => {
    await writeFile(admin, rule("send", "ask"));
    expect(await applyAlwaysAllow(home, { appName: "Slack", category: "send" })).toMatchObject({ written: false, reason: "managed" });
  });

  it("changes nothing when there is no administrator file", async () => {
    const loaded = await loadPolicy(home);
    expect(loaded.managed).toBeUndefined();
    expect(loaded.rules.every((entry) => entry.managed !== true)).toBe(true);
  });
});
