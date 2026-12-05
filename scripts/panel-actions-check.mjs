#!/usr/bin/env node
/*
 * Every read-only action of the control panel's Tools section, run through the real CLI in a temporary home.
 *
 *   npm run build && node scripts/panel-actions-check.mjs
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "packages", "osseo-cli", "dist");
const { panelActions, buildArgs, cliRunner } = await import(pathToFileURL(path.join(dist, "panel", "actions.js")).href);
const home = mkdtempSync(path.join(os.tmpdir(), "osseo-panel-actions-"));
const config = path.join(home, "config.json");
writeFileSync(config, JSON.stringify({ schemaVersion: 1, overlay: { mode: "off" } }));
const run = cliRunner(path.join(dist, "index.js"), home, config, 90_000);
// journal-show is left out: with nothing recorded it answers with an error, which is right.
const READ_ONLY = ["doctor", "selftest", "connect-status", "shortcut-status", "host-status", "audit", "failures", "replay-list", "workflow-list", "schedule-list", "memory-list", "task-list", "version"];
let failed = 0;
try {
  const actions = await panelActions(home);
  for (const id of READ_ONLY) {
    const built = buildArgs(actions.find((action) => action.id === id), { since: "7d" });
    const result = await run(built.args);
    if (!result.ok) failed += 1;
    console.log(`${result.ok ? "PASS" : "FAIL"}  ${id}${result.ok ? "" : `  (${result.output.slice(0, 300)})`}`);
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
console.log(`\n${READ_ONLY.length - failed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
