#!/usr/bin/env node
/*
 * The Windows counterpart of the Linux live check: the built MCP server over stdio, driving a real window the way an
 * agent does. It opens its own test window (and one Notepad), moves the mouse and types, so run it on a test machine
 * or in CI.
 *
 *   npm run build && node scripts\windows-live-check.mjs [--cards]
 *
 * --cards runs the same checks with the side panel, screen edge, click ring and approval cards on screen.
 * --host runs them through the shared per-user host, as `osseo start` does, and checks that two sessions share it.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

if (process.platform !== "win32") {
  console.log(`SKIP  this check drives Windows; nothing to do on ${process.platform}`);
  process.exit(0);
}
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(REPO, "packages", "mcp-server", "dist", "index.js");
const CLI = path.join(REPO, "packages", "osseo-cli", "dist", "index.js");
const TITLE = "Osseo Live Window";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === "" ? "" : `  (${String(detail).slice(0, 700)})`}`);
};

const FORM = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$log = $env:OSSEO_LIVE_LOG
function Note($text) { [System.IO.File]::AppendAllText($log, $text + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false))) }
$form = New-Object System.Windows.Forms.Form
$form.Text = '${TITLE}'
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(120, 120)
$form.Size = New-Object System.Drawing.Size(520, 340)
$box = New-Object System.Windows.Forms.TextBox
$box.Location = New-Object System.Drawing.Point(20, 20); $box.Size = New-Object System.Drawing.Size(460, 24); $box.AccessibleName = 'Name'
# A Windows Forms text box has no Ctrl+A of its own; Notepad, Chrome and Office do.
$box.Add_KeyDown({ param($s, $e) if ($e.Control -and $e.KeyCode -eq [System.Windows.Forms.Keys]::A) { $s.SelectAll(); $e.SuppressKeyPress = $true } })
$status = New-Object System.Windows.Forms.Label
$status.Location = New-Object System.Drawing.Point(20, 130); $status.Size = New-Object System.Drawing.Size(460, 40); $status.Text = 'Waiting'
$save = New-Object System.Windows.Forms.Button
$save.Text = 'Save'; $save.Location = New-Object System.Drawing.Point(20, 70); $save.Size = New-Object System.Drawing.Size(140, 40)
$save.Add_Click({ $status.Text = 'Saved: ' + $box.Text; $status.BackColor = [System.Drawing.Color]::LightGreen; Note ('save ' + $box.Text) })
$count = New-Object System.Windows.Forms.Button
$count.Text = 'Count'; $count.Location = New-Object System.Drawing.Point(180, 70); $count.Size = New-Object System.Drawing.Size(140, 40)
$script:clicks = 0
$count.Add_Click({ $script:clicks += 1; $status.Text = 'Count ' + $script:clicks; Note ('count ' + $script:clicks) })
$delete = New-Object System.Windows.Forms.Button
$delete.Text = 'Delete account'; $delete.Location = New-Object System.Drawing.Point(340, 70); $delete.Size = New-Object System.Drawing.Size(140, 40)
$delete.Add_Click({ $status.Text = 'Deleted'; Note 'deleted' })
$password = New-Object System.Windows.Forms.TextBox
$password.Location = New-Object System.Drawing.Point(20, 200); $password.Size = New-Object System.Drawing.Size(460, 24); $password.UseSystemPasswordChar = $true; $password.AccessibleName = 'Password'; $password.Text = 'hunter2-secret'
$nothing = New-Object System.Windows.Forms.Button
$nothing.Text = 'Does nothing'; $nothing.Location = New-Object System.Drawing.Point(20, 240); $nothing.Size = New-Object System.Drawing.Size(140, 36)
$locked = New-Object System.Windows.Forms.Button
$locked.Text = 'Locked'; $locked.Location = New-Object System.Drawing.Point(180, 240); $locked.Size = New-Object System.Drawing.Size(140, 36); $locked.Enabled = $false
$form.Controls.AddRange(@($box, $status, $save, $count, $delete, $password, $nothing, $locked))
$form.Add_Shown({ $form.Activate() })
[void]$form.ShowDialog()
`;

const home = mkdtempSync(path.join(os.tmpdir(), "osseo-win-live-"));
const logFile = path.join(home, "window.log");
writeFileSync(logFile, "");
const windowLog = () => readFileSync(logFile, "utf8");
const formFile = path.join(home, "form.ps1");
writeFileSync(formFile, FORM);
const config = path.join(home, "config.json");
const CARDS = process.argv.includes("--cards");
writeFileSync(config, JSON.stringify({ schemaVersion: 1, overlay: CARDS ? { windows: true, frame: "always", targetRing: true } : { mode: "off" }, approvals: { chat: false } }));
const HOST = process.argv.includes("--host");
const env = { ...process.env, OSSEO_HOME: home, OSSEO_CONFIG: config, ...(HOST ? { OSSEO_HOST: "1" } : {}) };
if (!HOST) delete env.OSSEO_HOST;
delete env.OSSEO_TOOLS_PROFILE;

let form;
let client;
try {
  client = new Client({ name: "windows-live-check", version: "1" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env }));
  const call = async (name, args = {}) => {
    const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    const body = JSON.parse(reply.content.find((item) => item.type === "text").text);
    body.image = reply.content.some((item) => item.type === "image");
    return body;
  };
  const why = (r) => r.error ? `${r.error.code}: ${r.error.message}` : JSON.stringify({ data: r.data, observations: r.observations });
  const numberOf = (list, role, name) => {
    const line = String(list).split("\n").find((item) => item.includes(role) && item.includes(`"${name}"`));
    return line === undefined ? undefined : Number(/^\[(\d+)\]/.exec(line)[1]);
  };

  form = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", formFile], { env: { ...process.env, OSSEO_LIVE_LOG: logFile }, stdio: "ignore" });
  let target;
  for (let i = 0; i < 60 && target === undefined; i += 1) {
    await sleep(500);
    const listed = await call("windows");
    target = listed.data?.windows?.find((window) => window.title === TITLE);
    if (!listed.ok && i === 0) console.log(`NOTE  windows: ${why(listed)}`);
  }
  check("windows lists the test window", target !== undefined);
  if (target === undefined) throw new Error("no test window");

  if (CARDS) await sleep(12_000); // The card process takes about ten seconds to start the first time.

  const focus = await call("windows", { focus: target.windowId });
  check("windows focuses it", focus.ok === true, why(focus));

  let seen = await call("see", { picture: "none" });
  check("see reads the window through its accessibility tree", seen.ok && seen.data.source === "accessibility", why(seen));
  const list = () => String(seen.data?.list ?? "");
  check("see numbers the field and the buttons", numberOf(list(), "entry", "Name") !== undefined && numberOf(list(), "button", "Save") !== undefined, list());
  check("see never shows the password", !list().includes("hunter2") && /blocked/.test(list()), list());

  const pictured = await call("see", { picture: "plain" });
  check("see returns a picture without ffmpeg", pictured.ok && pictured.image && pictured.data.pictureMap !== undefined, why(pictured));
  seen = pictured;

  const ocr = await call("vision.find_text_on_screen", { query: "account" });
  const box = ocr.data?.matches?.[0]?.screenBounds;
  const frame = (await call("windows")).data?.windows?.find((window) => window.windowId === target.windowId)?.bounds;
  check("text on screen is read with Windows OCR, with its place on screen", ocr.ok && box !== undefined && frame !== undefined && box.x >= frame.x && box.x < frame.x + frame.width && box.y >= frame.y && box.y < frame.y + frame.height, `${why(ocr)} frame=${JSON.stringify(frame)}`);

  const typed = await call("type", { n: numberOf(list(), "entry", "Name"), text: "Ada Lovelace" });
  check("type fills the numbered field", typed.ok === true, why(typed));
  seen = await call("see", { picture: "none" });
  check("see reads the typed value back", list().includes('= "Ada Lovelace"'), list());

  const saved = await call("click", { n: numberOf(list(), "button", "Save") });
  await sleep(500);
  check("click by number presses Save", saved.ok === true && windowLog().includes("save Ada Lovelace"), `${why(saved)} log=${windowLog()}`);
  check("the click reports that the screen changed", saved.data?.effect?.screenChanged === true, JSON.stringify(saved.data?.effect));

  const again = await call("see", { picture: "plain" });
  const countN = numberOf(again.data?.list, "button", "Count");
  const map = again.data?.pictureMap;
  const tree = await call("ui.find", { query: "Count", role: "push button" });
  const bounds = tree.data?.candidates?.find((item) => item.name === "Count")?.bounds;
  if (map !== undefined && bounds !== undefined) {
    const x = Math.round((bounds.x + bounds.width / 2 - map.origin.x) * map.scale);
    const y = Math.round((bounds.y + bounds.height / 2 - map.origin.y) * map.scale);
    const clicked = await call("click", { x, y });
    await sleep(500);
    check("click by picture position lands on its target", clicked.ok === true && windowLog().includes("count 1"), `${why(clicked)} at ${x},${y}`);
  } else {
    check("click by picture position lands on its target", false, `no picture map or bounds (count is ${countN}): ${why(tree)}`);
  }

  seen = await call("see", { picture: "none" });
  await call("click", { n: numberOf(list(), "entry", "Name") });
  const keyed = await call("key", { keys: ["ctrl", "a"] });
  const replaced = await call("type", { text: "Grace" });
  seen = await call("see", { picture: "none" });
  check("key and typing without a number replace the focused text", keyed.ok && replaced.ok && list().includes('= "Grace"'), `${why(keyed)} ${why(replaced)} ${list()}`);

  const waited = await call("wait", { text: "Count 1", timeoutMs: 5000 });
  check("wait finds text in the window", waited.ok === true, why(waited));

  const scrolled = await call("scroll", { direction: "down", n: numberOf(list(), "button", "Save") });
  const scrolledUp = await call("scroll", { direction: "up", n: numberOf(list(), "button", "Save") });
  check("scroll runs over a numbered element, down and up", scrolled.ok === true && scrolledUp.ok === true, `${why(scrolled)} ${why(scrolledUp)}`);

  const planned = await call("steps", { steps: [{ tool: "see", input: { picture: "none" } }, { tool: "key", input: { keys: "Tab" } }] });
  check("steps runs a plan", planned.ok === true, why(planned));

  seen = await call("see", { picture: "none" });
  const asked = await call("click", { n: numberOf(list(), "button", "Delete account") });
  await sleep(500);
  check("a delete button asks first and nothing is pressed", asked.error?.code === "confirmation_required" && !windowLog().includes("deleted"), why(asked));
  if (CARDS) {
    await sleep(2500);
    const activity = JSON.parse(readFileSync(path.join(home, "run", "activity.json"), "utf8"));
    check("the cards are drawn while an approval waits", activity.overlay?.started === true && activity.overlay?.visible === true, JSON.stringify(activity.overlay));
    const listed = await call("windows");
    const cardWindows = (listed.data?.windows ?? []).filter((window) => window.title === "Osseo overlay");
    check("Osseo's own cards are not offered to the agent as windows", cardWindows.length === 0, `${cardWindows.length} card windows listed`);
  }
  const token = asked.confirmation?.tokenId;
  if (token !== undefined) {
    execFileSync(process.execPath, [CLI, "confirm", token], { env, stdio: "pipe" });
    seen = await call("see", { picture: "none" });
    await call("windows", { focus: target.windowId });
    seen = await call("see", { picture: "none" });
    const done = await call("click", { n: numberOf(list(), "button", "Delete account"), confirmationToken: token });
    await sleep(500);
    check("after osseo confirm the same click runs once", done.ok === true && windowLog().includes("deleted"), why(done));
  } else {
    check("after osseo confirm the same click runs once", false, "no token");
  }

  seen = await call("see", { picture: "none" });
  const dragged = await call("drag", { fromN: numberOf(list(), "button", "Save"), toN: numberOf(list(), "button", "Count") });
  check("drag runs between numbered elements", dragged.ok === true, why(dragged));

  const guided = await call("guide.show", { steps: [{ label: "Count", text: "Press Count here" }] });
  if (CARDS) check("guide mode draws a mark on a named control", guided.ok === true, why(guided));
  else console.log(`NOTE  guide.show without cards: ${guided.ok ? "ok" : guided.error?.code}`);
  await call("guide.clear");

  // The older tools keep working beside the numbered ones; these mirror the Linux live check.
  await call("windows", { focus: target.windowId });
  const activeWindow = { windowId: target.windowId };
  // The first press moves the keyboard focus to the button, which is a visible change. The second changes nothing.
  await call("desktop.click", { label: "Does nothing", activeWindow });
  const quiet = await call("desktop.click", { label: "Does nothing", activeWindow });
  check("a click by label on a control that does nothing reports no change", quiet.ok && quiet.data?.effect?.screenChanged === false, why(quiet));
  const loud = await call("desktop.click", { label: "Count", activeWindow });
  check("a click by label that changes the window reports the change", loud.ok && loud.data?.effect?.screenChanged === true, why(loud));
  const disabled = await call("desktop.click", { label: "Locked", activeWindow });
  check("a disabled control is refused by name", !disabled.ok && /disabled/i.test(why(disabled)), why(disabled));
  const near = await call("desktop.click", { label: "Does not", activeWindow });
  check("a near-miss name is refused and the real name is suggested", !near.ok && JSON.stringify(near).includes("Does nothing"), JSON.stringify(near));

  const exact = "Zoë paid 5€ — “quoted” & 100% sure; a/b\\c";
  seen = await call("see", { picture: "none" });
  await call("type", { n: numberOf(list(), "entry", "Name"), text: exact });
  await call("desktop.click", { label: "Save", activeWindow });
  await sleep(500);
  check("typed text arrives exactly (punctuation, accents, euro sign)", windowLog().includes("save " + exact), windowLog().split("\n").slice(-3).join(" | "));

  const read = await call("screen.read", {});
  check("screen.read names the controls", read.ok && JSON.stringify(read.data).includes("Does nothing") && !JSON.stringify(read.data).includes("hunter2"), why(read));

  const shot = await call("desktop.screenshot", { inline: true, includeActiveWindowOnly: true });
  const shotId = shot.data?.inline?.screenshotId ?? shot.data?.screenshotMetadata?.screenshotId;
  check("a screenshot comes back as an inline JPEG with an id", shot.ok && shot.image && typeof shotId === "string", why(shot));
  const countBounds = (await call("ui.find", { query: "Count", role: "push button" })).data?.candidates?.find((item) => item.name === "Count")?.bounds;
  const origin = shot.data?.screenshotMetadata?.screenOrigin;
  const scale = shot.data?.inline?.scale ?? 1;
  if (shotId !== undefined && countBounds !== undefined && origin !== undefined) {
    const pressedBefore = (windowLog().match(/^count /gm) ?? []).length;
    const byShot = await call("desktop.click", { screenshotId: shotId, imageX: Math.round((countBounds.x + countBounds.width / 2 - origin.x) * scale), imageY: Math.round((countBounds.y + countBounds.height / 2 - origin.y) * scale), activeWindow });
    await sleep(500);
    check("a click at a point in the picture lands on the control there", byShot.ok && (windowLog().match(/^count /gm) ?? []).length === pressedBefore + 1, why(byShot));
  } else {
    check("a click at a point in the picture lands on the control there", false, "no screenshot id, origin or bounds");
  }
  const unknownShot = await call("desktop.click", { screenshotId: "shot_unknown_000000", imageX: 5, imageY: 5, activeWindow });
  check("an unknown screenshot id is refused", !unknownShot.ok, why(unknownShot));

  const nameBounds = (await call("ui.find", { query: "Name", role: "entry" })).data?.candidates?.[0]?.bounds;
  const nameValue = async () => /entry "Name"(?: = "([^"]*)")?/.exec(String((await call("see", { picture: "none" })).data?.list))?.[1] ?? "";
  if (nameBounds !== undefined) {
    const at = { x: nameBounds.x + 40, y: nameBounds.y + Math.round(nameBounds.height / 2), activeWindow };
    const set = await call("desktop.set_field", { ...at, text: "first value" });
    check("set_field replaces the text and reads it back", set.ok && (await nameValue()) === "first value", why(set));
    const appended = await call("desktop.set_field", { ...at, text: " more", replace: false });
    check("set_field with replace false appends at the end", appended.ok && (await nameValue()) === "first value more", `${why(appended)} value=${await nameValue()}`);
    const cleared = await call("desktop.set_field", { ...at, text: "" });
    check("set_field with empty text clears the field", cleared.ok && (await nameValue()) === "", why(cleared));
  } else {
    check("set_field replaces the text and reads it back", false, "the Name field was not found");
  }
  const passwordBounds = (await call("ui.find", { query: "Password" })).data?.candidates?.[0]?.bounds;
  if (passwordBounds !== undefined) {
    const secret = await call("desktop.set_field", { x: passwordBounds.x + 40, y: passwordBounds.y + Math.round(passwordBounds.height / 2), activeWindow, text: "nope" });
    check("set_field refuses a password field", !secret.ok && /sensitive|password/i.test(why(secret)), why(secret));
  } else {
    check("set_field refuses a password field", false, "the password field was not found");
  }

  const missed = await call("computer.run_steps", { steps: [
    { tool: "desktop.click", input: { label: "Count", activeWindow }, expect: { screenChanged: true } },
    { tool: "desktop.click", input: { label: "Does nothing", activeWindow }, expect: { windowTitle: "Not this window" } },
    { tool: "desktop.click", input: { label: "Count", activeWindow } }
  ] });
  check("a missed expectation stops the plan at that step", !missed.ok && /expectation/i.test(why(missed)), why(missed));
  const textPlan = await call("computer.run_steps", { steps: [{ tool: "desktop.click", input: { label: "Count", activeWindow }, expect: { textVisible: "Count " } }] });
  check("a textVisible expectation passes when the text is on screen", textPlan.ok === true, why(textPlan));

  // A real Windows file dialog.
  const picked = path.join(home, "picked.txt");
  writeFileSync(picked, "x");
  const dialogOut = path.join(home, "dialog.txt");
  const dialogScript = path.join(home, "dialog.ps1");
  writeFileSync(dialogScript, "Add-Type -AssemblyName System.Windows.Forms\n$d = New-Object System.Windows.Forms.OpenFileDialog\n$d.Title = 'Open File'\nif ($d.ShowDialog() -eq 'OK') { [System.IO.File]::WriteAllText($env:OSSEO_DIALOG_OUT, $d.FileName) }\n");
  const dialogProcess = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", dialogScript], { env: { ...process.env, OSSEO_DIALOG_OUT: dialogOut }, stdio: "ignore" });
  let dialog;
  for (let i = 0; i < 40 && dialog === undefined; i += 1) {
    await sleep(500);
    dialog = (await call("windows")).data?.windows?.find((window) => window.title === "Open File");
  }
  check("Osseo lists an open file dialog", dialog !== undefined);
  if (dialog !== undefined) {
    await call("windows", { focus: dialog.windowId });
    const bare = await call("desktop.file_dialog_select", { path: picked, windowId: dialog.windowId });
    check("file_dialog_select asks before typing a path", !bare.ok && !existsSync(dialogOut), why(bare));
    const preview = await call("desktop.file_dialog_select", { path: picked, windowId: dialog.windowId, dryRun: true });
    const dialogToken = preview.confirmation?.tokenId;
    if (dialogToken !== undefined) execFileSync(process.execPath, [CLI, "confirm", dialogToken], { env, stdio: "pipe" });
    await call("windows", { focus: dialog.windowId });
    const selected = await call("desktop.file_dialog_select", { path: picked, windowId: dialog.windowId, ...(dialogToken === undefined ? {} : { confirmationToken: dialogToken }) });
    await sleep(800);
    // The temp folder may be spelled with a short name (RUNNER~1); the dialog answers with the long one.
    const same = (a, b) => realpathSync.native(a).toLowerCase() === realpathSync.native(b).toLowerCase();
    check("file_dialog_select picks the file and the dialog closes", selected.ok && existsSync(dialogOut) && same(readFileSync(dialogOut, "utf8"), picked), `${why(selected)} got=${existsSync(dialogOut) ? readFileSync(dialogOut, "utf8") : "nothing"}`);
  }
  if (dialogProcess.exitCode === null) spawn("taskkill", ["/pid", String(dialogProcess.pid), "/T", "/F"], { stdio: "ignore" });
  await call("windows", { focus: target.windowId });

  if (HOST) {
    const second = new Client({ name: "windows-live-check-2", version: "1" }, { capabilities: {} });
    await second.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env }));
    const reply = await second.callTool({ name: "see", arguments: { picture: "none" } }, undefined, { timeout: 120_000 });
    const hostStatus = JSON.parse(execFileSync(process.execPath, [CLI, "host", "status", "--json"], { env, encoding: "utf8" }));
    check("two sessions share one host", JSON.parse(reply.content.find((item) => item.type === "text").text).ok === true && (hostStatus.data ?? hostStatus).sessions === 2, JSON.stringify(hostStatus));
    if (CARDS) {
      await sleep(3000);
      const drawing = execFileSync("powershell.exe", ["-NoProfile", "-Command", `@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${path.basename(home)}*' -and $_.CommandLine -like '*windows-overlay.ps1*' }).Count`], { encoding: "utf8" }).trim();
      check("both sessions draw through one card process", drawing === "1", `${drawing} card processes`);
    }
    await second.close();
    await sleep(1500);
    const still = await call("status");
    check("closing one session leaves the other working", still.ok === true, why(still));
  }

  const before = (await call("windows")).data?.windows?.map((window) => window.windowId) ?? [];
  const opened = await call("open", { app: "notepad" });
  let notepad;
  for (let i = 0; i < 30 && notepad === undefined; i += 1) {
    await sleep(500);
    notepad = (await call("windows")).data?.windows?.find((window) => !before.includes(window.windowId) && /notepad/i.test(`${window.appName} ${window.title}`));
  }
  check("open starts an app and its window appears", opened.ok === true && notepad !== undefined, why(opened));
  await sleep(1500);
  const front = await call("see", { picture: "none" });
  check("the opened app is in front", notepad !== undefined && front.data?.window?.id === notepad.windowId, `front=${JSON.stringify(front.data?.window)} notepad=${JSON.stringify(notepad)}`);
  if (notepad !== undefined) {
    const note = await call("type", { text: "typed by Osseo" });
    check("typing goes into the opened app", note.ok === true, why(note));
  }

  execFileSync(process.execPath, [CLI, "agent", "stop"], { env, stdio: "pipe" });
  const refused = await call("key", { keys: "Escape" });
  check("agent stop refuses the next action", refused.error?.code === "emergency_stop_requested", why(refused));
  execFileSync(process.execPath, [CLI, "agent", "resume", "--stop"], { env, stdio: "pipe" });

  // The Stop keyboard shortcut. It writes to this test's own Start menu entry and removes it afterwards.
  const shortcut = (...args) => execFileSync(process.execPath, [CLI, "shortcut", ...args], { env, encoding: "utf8" });
  if (!shortcut("status").includes('"installed": false')) {
    console.log("NOTE  a Stop shortcut is already installed on this machine; its check is skipped");
  } else {
    try {
      shortcut("install", "--apply");
      check("shortcut install writes the Stop hotkey", shortcut("status").includes('"installed": true'), shortcut("status"));
      await sleep(5000); // Explorer notices a new Start menu entry after a moment.
      await call("windows", { focus: target.windowId });
      await call("key", { keys: ["ctrl", "alt", "shift", "x"] });
      let stopped = false;
      for (let i = 0; i < 30 && !stopped; i += 1) { await sleep(500); stopped = existsSync(path.join(home, "run", "stop.requested")); }
      console.log(`NOTE  pressing the hotkey on this machine ${stopped ? "stopped the agent" : "did not reach Explorer (no stop flag within 15 s)"}`);
      if (stopped) execFileSync(process.execPath, [CLI, "agent", "resume", "--stop"], { env, stdio: "pipe" });
    } finally {
      shortcut("remove", "--apply");
    }
    check("shortcut remove takes it away", shortcut("status").includes('"installed": false'));
  }

  const tray = (...args) => execFileSync(process.execPath, [CLI, "tray", ...args], { env, encoding: "utf8" });
  const trayState = () => { try { return readFileSync(path.join(home, "run", "tray.state"), "utf8"); } catch { return ""; } };
  const waitState = async (wanted) => { for (let i = 0; i < 40 && trayState() !== wanted; i += 1) await sleep(500); return trayState(); };
  try {
    tray("start");
    check("the tray icon starts and shows running", (await waitState("running")) === "running" && tray("status").includes('"running": true'), `state=${trayState()} ${tray("status")}`);
    execFileSync(process.execPath, [CLI, "agent", "stop"], { env, stdio: "pipe" });
    check("the tray follows the agent to stopped", (await waitState("stopped")) === "stopped", `state=${trayState()}`);
    execFileSync(process.execPath, [CLI, "agent", "resume", "--stop"], { env, stdio: "pipe" });
    if (trayState() !== "running" && trayState() !== "stopped") {
      // Say why: the same script in the foreground, with its output kept.
      const direct = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", path.join(home, "run", "windows-tray.ps1")], { env: { ...env, OSSEO_TRAY_HOME: home, OSSEO_TRAY_NODE: process.execPath, OSSEO_TRAY_ENTRY: CLI }, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      direct.stdout.on("data", (data) => { output += data; });
      direct.stderr.on("data", (data) => { output += data; });
      await sleep(12_000);
      console.log(`NOTE  tray in the foreground: exit=${direct.exitCode} state=${trayState()} output=${output.replace(/\s+/g, " ").slice(0, 900) || "(none)"}`);
      if (direct.exitCode === null) spawn("taskkill", ["/pid", String(direct.pid), "/T", "/F"], { stdio: "ignore" });
    }
  } finally {
    tray("stop");
  }
  check("tray stop ends it", tray("status").includes('"running": false'), tray("status"));

  const status = await call("status");
  check("status reports a usable desktop", status.ok === true && status.data?.desktop === undefined, why(status));

  // Ten identical calls that change nothing make the agent pause itself.
  await call("windows", { focus: target.windowId });
  let paused;
  const repeats = [];
  for (let i = 0; i < 14 && paused === undefined; i += 1) {
    const repeat = await call("desktop.click", { label: "Does nothing", activeWindow: { windowId: target.windowId } });
    repeats.push(repeat.error?.code ?? `changed=${repeat.data?.effect?.screenChanged}:${repeat.data?.effect?.reason ?? ""}`);
    if (repeat.error?.code === "pause_requested" || /paus/i.test(JSON.stringify(repeat.observations ?? []))) paused = repeat;
  }
  check("identical calls that change nothing trigger a self-pause", paused !== undefined, `no pause after 14 calls: ${repeats.join(", ")}`);
  execFileSync(process.execPath, [CLI, "agent", "resume", "--pause"], { env, stdio: "pipe" });

  // Closing the client ends the session: the server and its cards must go with it.
  await client.close();
  client = undefined;
  await sleep(6000);
  // The host outlives its sessions on purpose. Stopping it must leave nothing behind.
  if (HOST) {
    execFileSync(process.execPath, [CLI, "host", "stop"], { env, stdio: "pipe" });
    await sleep(6000);
  }
  const left = execFileSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${path.basename(home)}*' -and $_.CommandLine -match 'windows-overlay.ps1|windows-helper.ps1|mcp-server' } | ForEach-Object { '{0} {1}' -f $_.Name, $_.CommandLine }`], { encoding: "utf8" }).trim();
  check("ending the session ends the server, the helper and the cards", left === "", left);
} catch (error) {
  check("harness", false, error instanceof Error ? error.stack : String(error));
} finally {
  await client?.close().catch(() => undefined);
  if (form !== undefined && form.exitCode === null) spawn("taskkill", ["/pid", String(form.pid), "/T", "/F"], { stdio: "ignore" });
  spawn("taskkill", ["/im", "notepad.exe", "/F"], { stdio: "ignore" });
  await sleep(1000);
  try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* The temp folder is left behind. */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
