#!/usr/bin/env node
/*
 * Lanes, end to end, through the built server: one session in background placement drives three displays at the
 * same time (lane 1 its own, lanes 2 and 3 opened on first use).
 *
 * - `lane` is listed on the numbered tools and taken off before the tool sees the call;
 * - a search page in lane 1, Calculator in lane 2 and a document page in lane 3 run concurrently;
 * - each lane has its own numbers from see (a number from lane 3 never resolves in lane 1);
 * - status lists the lanes; an unknown lane is refused with lane_invalid; a lane in foreground with
 *   lanes_need_background;
 * - the same work in one lane takes longer than in three (timings printed);
 * - closing the client closes every lane's display.
 *
 *   npm run build && node scripts/lanes-check.mjs
 *
 * Needs an X session, Xephyr, at-spi2-core, gnome-calculator and Chrome. Pages are local files; nothing appears on
 * the person's screen (no viewer). Uses a temporary Osseo home that is removed at the end.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.platform !== "linux" || !process.env.DISPLAY) {
  console.log("SKIP  this check needs a Linux X session");
  process.exit(0);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "packages/mcp-server/dist/index.js");
const home = mkdtempSync(path.join(os.tmpdir(), "osseo-lanes-"));
const pages = mkdtempSync(path.join(os.tmpdir(), "osseo-lanes-pages-"));
writeFileSync(path.join(pages, "search.html"), `<!doctype html><title>Search</title><form onsubmit="event.preventDefault();document.getElementById('out').textContent='Results for '+document.getElementById('q').value;document.title='Searched'"><input id="q" aria-label="Query"><button>Search</button></form><p id="out"></p>`);
writeFileSync(path.join(pages, "doc.html"), `<!doctype html><title>Notes doc</title><textarea id="doc" aria-label="Document" rows="6" cols="50">TODO</textarea><button onclick="document.title='Saved '+document.getElementById('doc').value.length">Save</button>`);
writeFileSync(path.join(home, "config.json"), JSON.stringify({ schemaVersion: 1, execution: { placement: "background", backgroundViewer: false }, overlay: { mode: "off" }, attention: { sound: false }, approvals: { chat: false } }));
const env = { ...process.env, OSSEO_HOME: home, OSSEO_CONFIG: path.join(home, "config.json") };
delete env.OSSEO_HOST; delete env.OSSEO_HOST_AUTO;

let passed = 0; let failed = 0;
const check = (name, ok, detail = "") => { if (ok) passed += 1; else failed += 1; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`); };
const client = new Client({ name: "lanes-check", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env }));
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.find((item) => item.type === "text")?.text ?? "";
  try { return JSON.parse(text); } catch { return { ok: false, raw: text }; }
};
const numberOf = (list, pattern) => Number(pattern.exec(list ?? "")?.[1]);

async function search(lane) {
  const opened = await call("open", { url: pathToFileURL(path.join(pages, "search.html")).href, lane });
  const seen = await call("see", { lane, picture: "none" });
  const typed = await call("type", { lane, n: numberOf(seen.data?.list, /\[(\d+)\] [a-z]+ "Query"/), text: "osseo lanes", submit: true });
  const done = await call("wait", { lane, window: "Searched", timeoutMs: 5000 });
  return opened.ok && seen.ok && typed.ok && done.ok;
}
async function calculator(lane) {
  const opened = await call("open", { app: "gnome-calculator", lane });
  const keys = await call("key", { lane, sequence: ["1", "2", "asterisk", "7", "Return"] });
  const seen = await call("see", { lane, max: 3, picture: "none" });
  return opened.ok && keys.ok && /"84"/.test(seen.data?.list ?? "");
}
async function documentEdit(lane) {
  const opened = await call("open", { url: pathToFileURL(path.join(pages, "doc.html")).href, lane });
  const seen = await call("see", { lane, picture: "none" });
  const typed = await call("type", { lane, n: numberOf(seen.data?.list, /\[(\d+)\] [a-z]+ "Document"/), text: "Edited in a lane" });
  const save = await call("click", { lane, n: numberOf(seen.data?.list, /\[(\d+)\] button "Save"/) });
  const done = await call("wait", { lane, window: "Saved 16", timeoutMs: 5000 });
  return { ok: opened.ok && typed.ok && save.ok && done.ok, view: seen.data?.view };
}

try {
  const listed = await client.listTools();
  const laneTools = listed.tools.filter((tool) => tool.inputSchema?.properties?.lane !== undefined).map((tool) => tool.name).sort();
  check("lane is listed on the numbered tools", ["click", "key", "open", "see", "type", "wait", "windows"].every((name) => laneTools.includes(name)), laneTools.join(","));
  const status = await call("status", {});
  check("the session starts in background", status.data?.placement === "background", status.data?.display);

  // Warm-up: opens lanes 2 and 3 and the apps (cold starts are not what lanes speed up).
  const warm = await Promise.all([search(1), calculator(2), documentEdit(3)]);
  check("three lanes work at the same time", warm[0] && warm[1] && warm[2].ok, JSON.stringify([warm[0], warm[1], warm[2].ok]));
  const lanes = (await call("status", {})).data?.lanes ?? [];
  const displays = new Set([status.data?.display, ...lanes.map((lane) => lane.display)]);
  check("status lists lanes 2 and 3 on their own displays", lanes.length === 2 && displays.size === 3, JSON.stringify(lanes));
  const foreign = await call("click", { lane: 1, view: warm[2].view, n: 1 });
  check("a view from lane 3 is unknown in lane 1", foreign.error?.code === "view_unknown", foreign.error?.code);
  const bad = await call("see", { lane: 9 });
  check("an unknown lane is refused", bad.error?.code === "lane_invalid", bad.error?.code ?? bad.raw?.slice(0, 80));

  let started = Date.now();
  const parallel = await Promise.all([search(1), calculator(2), documentEdit(3)]);
  const parallelSeconds = (Date.now() - started) / 1000;
  started = Date.now();
  const serial = [await search(1), await calculator(1), (await documentEdit(1)).ok];
  const serialSeconds = (Date.now() - started) / 1000;
  check("the same work in one lane also works", serial.every(Boolean), JSON.stringify(serial));
  check("three lanes finish sooner than one", parallel[0] && parallel[1] && parallel[2].ok && parallelSeconds < serialSeconds, `3 lanes ${parallelSeconds.toFixed(1)} s, 1 lane ${serialSeconds.toFixed(1)} s`);

  const back = await call("status", { placement: "foreground" });
  const after = await call("see", { lane: 2 });
  check("lanes close when the session leaves background", back.data?.lanes === undefined && after.error?.code === "lanes_need_background", after.error?.code);
} finally {
  await client.close().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const records = existsSync(path.join(home, "run", "background-displays")) ? readdirSync(path.join(home, "run", "background-displays")) : [];
  check("no display record is left", records.length === 0, records.join(","));
  rmSync(home, { recursive: true, force: true });
  rmSync(pages, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
