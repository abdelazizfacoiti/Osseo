#!/usr/bin/env node
/*
 * What Windows background placement gained to match Linux: lanes (one session, several hidden desktops at once),
 * open { app, file } on a hidden desktop, Windows-key window shortcuts there, the viewer that opens by itself, one
 * agent's own pause, and the control panel's state on Windows.
 *
 *   npm run build && node scripts\windows-lanes-check.mjs
 *
 * Needs no administrator rights; the hidden desktops close with the server and the temp home is removed.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") {
  console.log(`SKIP  this check drives Windows; nothing to do on ${process.platform}`);
  process.exit(0);
}
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(REPO, "packages", "mcp-server", "dist", "index.js");
const CLI = path.join(REPO, "packages", "osseo-cli", "dist", "index.js");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === "" ? "" : `  (${String(detail).slice(0, 700)})`}`);
};
const realScreenTitles = () => execFileSync("powershell.exe", ["-NoProfile", "-Command", "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.MainWindowTitle }"], { encoding: "utf8" });
const screenWidth = () => Number(execFileSync("powershell.exe", ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width"], { encoding: "utf8" }).trim());

const home = mkdtempSync(path.join(os.tmpdir(), "osseo-win-lanes-"));
const config = path.join(home, "config.json");
// backgroundViewer is left at its default (on): the server opens the viewer itself.
writeFileSync(config, JSON.stringify({ schemaVersion: 1, execution: { placement: "background" }, overlay: { mode: "off" }, approvals: { chat: false } }));
const note = path.join(home, "lane-note.txt");
writeFileSync(note, "opened in lane two\r\n");
const noteOne = path.join(home, "lane-first.txt");
writeFileSync(noteOne, "opened in lane one\r\n");
const env = { ...process.env, OSSEO_HOME: home, OSSEO_CONFIG: config };
delete env.OSSEO_HOST;
delete env.OSSEO_TOOLS_PROFILE;
const cli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, "--json"], { env, encoding: "utf8" }));
const records = () => { try { return readdirSync(path.join(home, "run", "background-displays")).filter((file) => file.endsWith(".json")).map((file) => JSON.parse(readFileSync(path.join(home, "run", "background-displays", file), "utf8"))); } catch { return []; } };
const boundsOf = (window) => window?.bounds ?? (window?.width === undefined ? undefined : { x: window.x, y: window.y, width: window.width, height: window.height });

let client;
let panel;
try {
  client = new Client({ name: "windows-lanes-check", version: "1" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env }));
  const call = async (name, args = {}) => {
    const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    return JSON.parse(reply.content.find((item) => item.type === "text").text);
  };
  const why = (r) => r.error ? `${r.error.code}: ${r.error.message}` : JSON.stringify({ data: r.data, observations: r.observations }).slice(0, 500);
  const findPad = async (lane, pattern = /notepad/i) => {
    for (let i = 0; i < 40; i += 1) {
      const listed = (await call("windows", lane === 1 ? {} : { lane })).data?.windows ?? [];
      const found = listed.find((window) => pattern.test(window.title ?? ""));
      if (found !== undefined) return found;
      await sleep(500);
    }
    return undefined;
  };

  // 1. The viewer opens by itself, as on Linux.
  let viewerShown = false;
  for (let i = 0; i < 40 && !viewerShown; i += 1) { await sleep(500); viewerShown = /Osseo agents/.test(realScreenTitles()); }
  check("the server opens the viewer by itself in background", viewerShown, realScreenTitles());

  // 2. Lanes: lane 1 opens Notepad while lane 2 opens Notepad with a file, at the same time.
  const [one, two] = await Promise.all([call("open", { app: "notepad.exe", file: noteOne }), call("open", { app: "notepad.exe", file: note, lane: 2 })]);
  check("open runs in lane 1 and lane 2 at once", one.ok === true && two.ok === true, `${why(one)} | ${why(two)}`);
  check("lane 2 is its own hidden desktop with its own record", records().length === 2 && records().some((record) => /\.lane2$/.test(record.sessionId ?? "")), JSON.stringify(records()));
  const pad1 = await findPad(1, /lane-first/i);
  const pad2 = await findPad(2, /lane-note/i);
  check("open { app, file } opens the file on the hidden desktop", pad2 !== undefined, JSON.stringify((await call("windows", { lane: 2 })).data?.windows?.map((window) => window.title)));
  // By window handle: Windows 11 Notepad restores unsaved tabs, so another instance may show a same-named tab.
  const lane1 = (await call("windows")).data?.windows ?? [];
  check("lane 1 does not see lane 2's window", pad1 !== undefined && pad2 !== undefined && !lane1.some((window) => window.windowId === pad2.windowId), JSON.stringify(lane1));
  check("nothing from the lanes appears on the person's screen", !/lane-note/i.test(realScreenTitles()));
  // The agents window pictures every desktop for its tiles.
  const frames = () => records().filter((record) => existsSync(path.join(home, "run", "viewer", record.display, "frame.png"))).length;
  for (let i = 0; i < 30 && frames() < 2; i += 1) await sleep(500);
  const viewers = readdirSync(path.join(home, "run", "viewers")).join(",");
  check("one agents window shows both lanes", frames() === 2 && viewers === "all.json", `frames=${frames()} viewers=${viewers}`);

  // Typing in both lanes at once, each read back in its own lane.
  if (pad1 !== undefined && pad2 !== undefined) {
    await Promise.all([call("windows", { focus: pad1.windowId }), call("windows", { focus: pad2.windowId, lane: 2 })]);
    const [typed1, typed2] = await Promise.all([
      call("desktop.type_text", { text: "alpha lane", activeWindow: { windowId: pad1.windowId } }),
      call("key", { keys: "ctrl+end", lane: 2 }).then(() => call("type", { text: "bravo lane", lane: 2 }))
    ]);
    const [seen1, seen2, cross] = await Promise.all([
      call("wait", { text: "alpha", timeoutMs: 8000 }),
      call("wait", { text: "bravo", timeoutMs: 8000, lane: 2 }),
      call("wait", { text: "bravo lane", timeoutMs: 1500 })
    ]);
    check("typing in two lanes at once lands in each lane's own app", typed1.ok === true && typed2.ok === true && seen1.ok === true && seen2.ok === true && cross.ok !== true, `${why(typed1)} | ${why(typed2)} | ${why(seen1)} | ${why(seen2)} | cross=${cross.ok}`);
  }

  // 3. Windows-key shortcuts act on the hidden desktop's windows.
  if (pad1 !== undefined) {
    await call("windows", { focus: pad1.windowId });
    const maximized = await call("key", { keys: "win+up" });
    await sleep(500);
    const big = boundsOf(await findPad(1, /lane-first|alpha/i));
    const width = screenWidth();
    check("Win+Up maximizes the hidden app", maximized.ok === true && big !== undefined && big.width >= width - 40, `${why(maximized)} bounds=${JSON.stringify(big)} screen=${width}`);
    const left = await call("key", { keys: "win+left" });
    await sleep(500);
    const half = boundsOf(await findPad(1, /lane-first|alpha/i));
    check("Win+Left puts it on the left half", left.ok === true && half !== undefined && half.x <= 10 && Math.abs(half.width - width / 2) <= 40, `${why(left)} bounds=${JSON.stringify(half)} screen=${width}`);
    check("the shortcuts did not touch the person's screen", !/alpha lane/.test(realScreenTitles()));
  }

  // 4. Pausing one lane (what the viewer's Pause runs) leaves the other working; the session's pause reaches both.
  const laneId = records().find((record) => /\.lane2$/.test(record.sessionId ?? ""))?.sessionId;
  const sessionId = laneId?.replace(/\.lane2$/, "");
  if (laneId !== undefined) {
    cli("agent", "pause", "--session", laneId);
    const [paused2, free1] = await Promise.all([call("key", { keys: "end", lane: 2 }), call("key", { keys: "end" })]);
    check("one lane's pause stops only that lane", paused2.error?.code === "pause_requested" && free1.ok === true, `${why(paused2)} | ${why(free1)}`);
    cli("agent", "resume", "--session", laneId);
    cli("agent", "pause", "--session", sessionId);
    const held2 = await call("key", { keys: "end", lane: 2 });
    check("the session's pause also holds its lanes", held2.error?.code === "pause_requested", why(held2));
    cli("agent", "resume", "--session", sessionId);
    const back = await call("key", { keys: "end", lane: 2 });
    check("resume lets the lane act again", back.ok === true, why(back));
  }

  // 5. status lists the lanes; the panel lists the session on Windows.
  const status = await call("status");
  check("status lists the lanes", (status.data?.lanes ?? []).some((lane) => lane.lane === 2), why(status));
  panel = spawn(process.execPath, [CLI, "panel", "serve"], { env, stdio: "ignore", windowsHide: true });
  const tokenFile = path.join(home, "run", "panel", "token.json");
  for (let i = 0; i < 50 && !existsSync(tokenFile); i += 1) await sleep(100);
  const record = existsSync(tokenFile) ? JSON.parse(readFileSync(tokenFile, "utf8")) : undefined;
  const state = record === undefined ? undefined : await new Promise((resolve) => {
    const asked = request({ host: "127.0.0.1", port: record.port, path: "/api/state", headers: { cookie: `osseo_panel_${record.port}=${record.token}` } }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => { try { resolve(JSON.parse(text)); } catch { resolve(undefined); } });
    });
    asked.on("error", () => resolve(undefined));
    asked.end();
  });
  const listed = state?.agents?.find((agent) => agent.sessionId === sessionId);
  check("the control panel lists the session with its placement on Windows", listed?.placement === "background", JSON.stringify(state?.agents ?? state));

  // 6. Going foreground closes the lanes and their records.
  const fore = await call("status", { placement: "foreground" });
  await sleep(1000);
  check("going foreground closes the lanes", fore.data?.placement === "foreground" && records().length === 0, `${why(fore)} records=${JSON.stringify(records())}`);
} catch (error) {
  check("harness", false, error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  panel?.kill();
  try { execFileSync(process.execPath, [CLI, "viewer", "stop"], { env, stdio: "ignore" }); } catch { /* none open */ }
  await client?.close().catch(() => undefined);
  await sleep(3000);
  check("closing the session leaves no background record", records().length === 0, JSON.stringify(records()));
  try { rmSync(home, { recursive: true, force: true }); } catch { /* a viewer may still hold a frame for a moment */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
