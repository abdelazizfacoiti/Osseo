import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditCommand, csvCell } from "../audit-cli.js";

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true }))); });

async function homeWithLog(): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), "osseo-audit-"));
  homes.push(home);
  await mkdir(path.join(home, "logs"));
  const entry = (extra: Record<string, unknown>): string => JSON.stringify({ timestamp: "2026-12-01T10:00:00.000Z", sessionId: "s1", tool: "desktop.click", riskLevel: "medium", ok: true, approvalStatus: "not_required", inputSummary: "{}", durationMs: 5, ...extra });
  await writeFile(path.join(home, "logs", "osseo.jsonl"), [
    entry({}),
    entry({ timestamp: "2026-12-02T10:00:00.000Z", tool: "browser.click", sessionId: "s2", confirmationStatus: "tokenAccepted", policySource: "managed_rule:1" }),
    entry({ timestamp: "2026-12-03T10:00:00.000Z", ok: false, inputSummary: "=HYPERLINK(\"x\")" }),
    "{half a line"
  ].join("\n"));
  return home;
}

describe("osseo audit", () => {
  it("summarises, and says when a line could not be read", async () => {
    const home = await homeWithLog();
    const result = await auditCommand(["summary", "--json"], home, {});
    expect(result.data).toMatchObject({ actions: 3, sessions: 2, failed: 1, approvedByPerson: 1, decidedByAdministrator: 1 });
    expect(String((await auditCommand([], home, {})).data)).toMatch(/1 line\(s\) could not be read/);
  });

  it("exports a filtered CSV that a spreadsheet cannot run, and never overwrites", async () => {
    const home = await homeWithLog();
    const out = path.join(home, "actions.csv");
    expect((await auditCommand(["export", "--out", out, "--since", "2026-12-02T00:00:00Z"], home, {})).ok).toBe(true);
    const text = await readFile(out, "utf8");
    expect(text.trim().split("\r\n")).toHaveLength(3);
    expect(text).toContain("\"'=HYPERLINK(\"\"x\"\")\"");
    expect((await auditCommand(["export", "--out", out], home, {})).error).toMatch(/^file_exists/);
  });

  it("reads the log where the config file puts it", async () => {
    const home = await homeWithLog();
    const moved = path.join(home, "company", "records.jsonl");
    await mkdir(path.dirname(moved));
    await writeFile(moved, await readFile(path.join(home, "logs", "osseo.jsonl"), "utf8"));
    await rm(path.join(home, "logs"), { recursive: true });
    await writeFile(path.join(home, "config.json"), JSON.stringify({ schemaVersion: 1, logFile: moved }));
    expect((await auditCommand(["summary", "--json"], home, {})).data).toMatchObject({ actions: 3 });
  });

  it("has nothing to say without a log", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "osseo-audit-empty-"));
    homes.push(home);
    expect((await auditCommand([], home, {})).data).toBe("No actions recorded.");
    expect(csvCell(undefined)).toBe("");
  });
});
