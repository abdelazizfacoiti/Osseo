#!/usr/bin/env node
/*
 * Background placement on Windows: the server with execution.placement "background" works on a hidden desktop.
 * Apps open there, take typing and clicks, can be pictured and read, and nothing appears on the person's screen.
 *
 *   npm run build && node scripts\windows-background-check.mjs
 *
 * It needs no administrator rights and leaves nothing behind: the hidden desktop closes with the server.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.platform !== "win32") {
  console.log(`SKIP  this check drives Windows; nothing to do on ${process.platform}`);
  process.exit(0);
}
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(REPO, "packages", "mcp-server", "dist", "index.js");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  if (ok) passed += 1; else failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === "" ? "" : `  (${String(detail).slice(0, 700)})`}`);
};
/** Top-level windows on the person's own screen, by title. EnumWindows there never sees the hidden desktop. */
const realScreenTitles = () => execFileSync("powershell.exe", ["-NoProfile", "-Command", "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.MainWindowTitle }"], { encoding: "utf8" });

/** How many pixels of the person's screen are the guide's orange (245, 158, 11), from a BMP of the screen. */
const orangePixels = () => {
  const file = path.join(os.tmpdir(), `osseo-screen-${process.pid}.bmp`);
  execFileSync("powershell.exe", ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $p=New-Object System.Drawing.Bitmap($b.Width,$b.Height,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb); $g=[System.Drawing.Graphics]::FromImage($p); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $p.Save($env:OSSEO_SHOT,[System.Drawing.Imaging.ImageFormat]::Bmp)"], { env: { ...process.env, OSSEO_SHOT: file } });
  const bmp = readFileSync(file);
  rmSync(file, { force: true });
  const offset = bmp.readUInt32LE(10), width = bmp.readInt32LE(18), height = Math.abs(bmp.readInt32LE(22));
  const stride = Math.ceil((width * 3) / 4) * 4;
  let count = 0;
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const i = offset + y * stride + x * 3;
    if (Math.abs(bmp[i + 2] - 245) < 12 && Math.abs(bmp[i + 1] - 158) < 14 && bmp[i] < 40) count += 1;
  }
  return count;
};

const home = mkdtempSync(path.join(os.tmpdir(), "osseo-win-bg-"));
const config = path.join(home, "config.json");
writeFileSync(config, JSON.stringify({ schemaVersion: 1, execution: { placement: "background", backgroundViewer: false }, overlay: { mode: "off" }, approvals: { chat: false } }));
const page = path.join(home, "form.html");
writeFileSync(page, `<!doctype html><title>Osseo Background Form</title><label>Name <input id="name"></label><button onclick="document.title='Saved '+document.getElementById('name').value">Save name</button>`);
const env = { ...process.env, OSSEO_HOME: home, OSSEO_CONFIG: config };
delete env.OSSEO_HOST;
delete env.OSSEO_TOOLS_PROFILE;

const before = realScreenTitles();
let client;
try {
  client = new Client({ name: "windows-background-check", version: "1" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env }));
  const call = async (name, args = {}) => {
    const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    return JSON.parse(reply.content.find((item) => item.type === "text").text);
  };
  const why = (r) => r.error ? `${r.error.code}: ${r.error.message}` : JSON.stringify({ data: r.data, observations: r.observations });

  check("the server starts with a hidden desktop", existsSync(path.join(home, "run", "background-display.json")), "no run/background-display.json");

  const opened = await call("open", { app: "notepad.exe" });
  check("open starts an app on the hidden desktop", opened.ok === true, why(opened));
  let pad;
  for (let i = 0; i < 40 && pad === undefined; i += 1) {
    await sleep(500);
    pad = (await call("windows")).data?.windows?.find((window) => /notepad/i.test(window.title ?? ""));
  }
  check("windows lists the app's window", pad !== undefined);
  // Windows 11 Notepad reopens the last session's windows, which breaks the counts and positions below.
  const restored = ((await call("windows")).data?.windows ?? []).filter((window) => /notepad/i.test(window.title ?? "")).length;
  check("Notepad starts with one window (if not, turn off its \"continue previous session\" setting and close its windows)", restored <= 1, `windows=${restored}`);
  const after = realScreenTitles();
  check("nothing new appears on the person's screen", after.split("\n").filter((title) => /notepad/i.test(title)).length <= before.split("\n").filter((title) => /notepad/i.test(title)).length, after);

  if (pad !== undefined) {
    await call("windows", { focus: pad.windowId });
    const typed = await call("desktop.type_text", { text: "hello background 42", activeWindow: { windowId: pad.windowId } });
    check("typing reaches the hidden app", typed.ok === true, why(typed));
    await sleep(800);
    const read = await call("vision.find_text_on_screen", { query: "background" });
    check("the hidden app is pictured and its text read", read.ok === true && (read.data?.matches?.length ?? 0) > 0, why(read));
    if (!(read.ok === true && (read.data?.matches?.length ?? 0) > 0)) {
      const shot = await call("desktop.screenshot", { outputDir: path.join(home, "screenshots"), filename: "bg-debug.png", format: "png", includeActiveWindowOnly: true });
      if (typeof shot.data?.path === "string") { execFileSync("powershell.exe", ["-NoProfile", "-Command", `Copy-Item -LiteralPath '${shot.data.path}' -Destination "$env:TEMP\\bg-debug.png" -Force`]); console.log("NOTE  saved the picture to %TEMP%\\bg-debug.png"); }
      else console.log(`NOTE  screenshot: ${why(shot)}`);
    }
    const all = await call("desktop.hotkey", { keys: ["ctrl", "a"], activeWindow: { windowId: pad.windowId } });
    const retyped = await call("desktop.type_text", { text: "replaced 77", activeWindow: { windowId: pad.windowId } });
    await sleep(800);
    const replaced = await call("vision.find_text_on_screen", { query: "replaced" });
    const old = await call("vision.find_text_on_screen", { query: "background" });
    check("a key combination (Ctrl+A) reaches the hidden app", all.ok === true && (replaced.data?.matches?.length ?? 0) > 0 && (old.data?.matches?.length ?? 0) === 0, `retyped=${why(retyped)} replaced=${replaced.data?.matches?.length} old=${old.data?.matches?.length}`);
    if (!((replaced.data?.matches?.length ?? 0) > 0)) {
      const shot = await call("desktop.screenshot", { outputDir: path.join(home, "screenshots"), filename: "ctrl-a.png", format: "png", includeActiveWindowOnly: true });
      if (typeof shot.data?.path === "string") { execFileSync("powershell.exe", ["-NoProfile", "-Command", `Copy-Item -LiteralPath '${shot.data.path}' -Destination "$env:TEMP\\ctrl-a.png" -Force`]); console.log("NOTE  saved the picture to %TEMP%\\ctrl-a.png"); }
    }
    // Any key combination: Ctrl+Backspace deletes the word "77" (a plain Backspace would leave "7").
    await call("windows", { focus: pad.windowId });
    const word = await call("desktop.hotkey", { keys: ["ctrl", "backspace"], activeWindow: { windowId: pad.windowId } });
    await sleep(800);
    const gone77 = await call("vision.find_text_on_screen", { query: "7" });
    const kept = await call("vision.find_text_on_screen", { query: "replaced" });
    check("other key combinations reach the hidden app (Ctrl+Backspace)", word.ok === true && (gone77.data?.matches?.length ?? 1) === 0 && (kept.data?.matches?.length ?? 0) > 0, `${why(word)} sevens=${gone77.data?.matches?.length} replaced=${kept.data?.matches?.length}`);
    // Reading controls: the UI Automation worker joins the hidden desktop for the call.
    const ui = await call("ui.tree", { maxDepth: 8 });
    check("ui.tree reads the hidden app's controls", ui.ok === true && (ui.data?.nodeCount ?? 0) > 3, why(ui));
    const looked = await call("see", {});
    check("see reads the hidden app by UI Automation, not OCR", looked.ok === true && looked.data?.source === "accessibility", why(looked));
    const menu = await call("ui.find", { query: "File" });
    check("ui.find finds a control there", menu.ok === true && (menu.data?.candidates?.length ?? 0) > 0, why(menu));
    const outline = await call("screen.read", {});
    check("screen.read reads it", outline.ok === true, why(outline));
    const waited = await call("wait", { text: "replaced", timeoutMs: 8_000 });
    check("wait sees the app's text", waited.ok === true && waited.data?.matched === true, why(waited));
    const clip = await call("clipboard.set", { text: "from the clipboard" });
    const clipBack = await call("clipboard.get", {});
    check("the clipboard works there (kept apart from the person's)", clip.ok === true && (clipBack.ok === true || clipBack.error?.code === "confirmation_required"), `${why(clip)} ${why(clipBack)}`);
    const bounds = (await call("windows")).data?.windows?.find((window) => window.windowId === pad.windowId)?.bounds;
    const scrolled = await call("scroll", { direction: "down", amount: 2 });
    check("scroll works there", scrolled.ok === true, why(scrolled));
    const dragged = bounds === undefined ? { ok: false, error: { code: "no_bounds", message: "" } } : await call("drag", { fromX: bounds.x + 40, fromY: bounds.y + 120, toX: bounds.x + 200, toY: bounds.y + 120, space: "screen" });
    check("drag works there", dragged.ok === true, why(dragged));
    const pointer = bounds === undefined ? { ok: false, error: { code: "no_bounds", message: "" } } : await call("desktop.pointer", { action: "move_mouse", x: bounds.x + 100, y: bounds.y + 100, activeWindow: { windowId: pad.windowId } });
    check("desktop.pointer works there", pointer.ok === true, why(pointer));
    const guide = await call("guide.show", { steps: [{ label: "File", text: "The File menu" }] });
    check("guide.show marks a control for the viewer", guide.ok === true && guide.data?.where === "viewer" && existsSync(path.join(home, "run", "viewer", JSON.parse(readFileSync(path.join(home, "run", "background-display.json"), "utf8")).display, "guide.json")), why(guide));
    await call("guide.clear", {});
  }

  const web = await call("open", { url: pathToFileURL(page).href });
  check("the agent's browser opens a page in the background", web.ok === true, why(web));
  const seen = await call("see", {});
  const list = String(seen.data?.list ?? seen.data?.text ?? JSON.stringify(seen.data ?? {}));
  const number = (role, name) => { const line = list.split("\n").find((item) => item.includes(role) && item.includes(name)); return line === undefined ? undefined : Number(/\[(\d+)\]/.exec(line)?.[1]); };
  const field = number("textbox", "Name") ?? number("entry", "Name");
  const button = number("button", "Save name");
  if (field !== undefined) await call("type", { n: field, text: "Ada" });
  const clicked = button === undefined ? { ok: false, error: { code: "no_button", message: list.slice(0, 400) } } : await call("click", { n: button });
  await sleep(800);
  const titles = (await call("windows")).data?.windows?.map((window) => window.title) ?? [];
  check("the agent's browser is on the hidden desktop and took the form", clicked.ok === true && titles.some((title) => /Saved Ada/.test(title ?? "")), `${why(clicked)} titles=${JSON.stringify(titles)}`);
  check("the browser did not appear on the person's screen", !/Osseo Background Form|Saved Ada/.test(realScreenTitles()));

  // A second agent gets its own hidden desktop and does not see the first one's windows.
  const second = new Client({ name: "windows-background-check-2", version: "1" }, { capabilities: {} });
  await second.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env }));
  try {
    const call2 = async (name, args = {}) => JSON.parse((await second.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })).content.find((item) => item.type === "text").text);
    const records = () => { try { return readdirSync(path.join(home, "run", "background-displays")).length; } catch { return 0; } };
    const listed = await call2("windows");
    check("a second agent gets its own hidden desktop", records() === 2 && listed.ok === true, `records=${records()} ${why(listed)}`);
    check("the second agent does not see the first one's windows", !(listed.data?.windows ?? []).some((window) => /notepad|Saved Ada/i.test(window.title ?? "")), JSON.stringify(listed.data?.windows?.map((window) => window.title)));
    // Both agents act at the same time: the first types into its Notepad while the second opens its own app.
    if (pad !== undefined) await call("windows", { focus: pad.windowId });
    const [typedA, openedB] = await Promise.all([
      pad === undefined ? Promise.resolve({ ok: false, error: { code: "no_pad", message: "" } }) : call("desktop.type_text", { text: " and more", activeWindow: { windowId: pad.windowId } }),
      call2("open", { app: "notepad.exe" })
    ]);
    let padB;
    for (let i = 0; i < 40 && padB === undefined; i += 1) { await sleep(500); padB = (await call2("windows")).data?.windows?.find((window) => /notepad/i.test(window.title ?? "")); }
    const aPads = ((await call("windows")).data?.windows ?? []).filter((window) => /notepad/i.test(window.title ?? "")).length;
    check("both agents act at the same time, each on its own desktop", typedA.ok === true && openedB.ok === true && padB !== undefined && aPads === 1, `typed=${typedA.ok} opened=${openedB.ok} padB=${padB !== undefined} aPads=${aPads} titles=${JSON.stringify((await call("windows")).data?.windows?.map((window) => window.title))} ${why(typedA).slice(0, 150)} ${why(openedB).slice(0, 150)}`);
    if (padB !== undefined) {
      const typedB = await call2("desktop.type_text", { text: "second agent", activeWindow: { windowId: padB.windowId } });
      await sleep(600);
      const readB = await call2("vision.find_text_on_screen", { query: "second" });
      const readA = await call("vision.find_text_on_screen", { query: "second" });
      check("each agent's typing lands only on its own desktop", typedB.ok === true && (readB.data?.matches?.length ?? 0) > 0 && (readA.data?.matches?.length ?? 0) === 0, `${why(typedB)} b=${readB.data?.matches?.length} a=${readA.data?.matches?.length}`);
    }
  } finally {
    await second.close().catch(() => undefined);
  }

  // The viewer: a window on the person's screen showing the hidden desktop.
  const CLI = path.join(REPO, "packages", "osseo-cli", "dist", "index.js");
  const viewer = (...args) => execFileSync(process.execPath, [CLI, "viewer", ...args], { env, encoding: "utf8" });
  const started = viewer("start");
  check("viewer start opens the viewer", started.includes('"running": true'), started);
  const desk = JSON.parse(readFileSync(path.join(home, "run", "background-display.json"), "utf8")).display;
  const frame = path.join(home, "run", "viewer", desk.replace(/[^A-Za-z0-9-]/g, ""), "frame.png");
  for (let i = 0; i < 30 && !existsSync(frame); i += 1) await sleep(500);
  check("the viewer shows pictures of the hidden desktop", existsSync(frame) && readFileSync(frame).subarray(1, 4).toString() === "PNG");
  let shown = false;
  for (let i = 0; i < 30 && !shown; i += 1) { await sleep(500); shown = /Osseo agents/.test(realScreenTitles()); }
  check("the viewer window is on the person's screen", shown);
  // Guide marks drawn by the viewer over its picture: orange boxes appear on the person's screen.
  if (pad !== undefined) {
    await call("windows", { focus: pad.windowId });
    await sleep(1_500);
    const before = orangePixels();
    const marked = await call("guide.show", { steps: [{ label: "File", text: "Open the File menu" }] });
    await sleep(2_500);
    const during = orangePixels();
    await call("guide.clear", {});
    await sleep(1_500);
    const after = orangePixels();
    check("the viewer draws the guide marks over the hidden window", marked.ok === true && during > before + 40 && after < during, `${why(marked)} before=${before} during=${during} after=${after}`);
    // waitForClick: the person's click on a box in the viewer (stood in for here by the command the viewer runs on
    // a real click) ends the wait and goes on to the app.
    const desk2 = JSON.parse(readFileSync(path.join(home, "run", "background-display.json"), "utf8")).display;
    const waiting = call("guide.show", { steps: [{ label: "File", text: "Open the File menu" }], waitForClick: true, waitSeconds: 30 });
    let guideFile;
    for (let i = 0; i < 20 && guideFile === undefined; i += 1) { await sleep(300); try { guideFile = JSON.parse(readFileSync(path.join(home, "run", "viewer", desk2, "guide.json"), "utf8")); } catch { /* not yet */ } }
    const mark = guideFile?.marks?.[0];
    if (mark !== undefined) execFileSync(process.execPath, [CLI, "viewer", "guide-click", "--desktop", desk2, "--x", String(mark.x + Math.floor(mark.width / 2)), "--y", String(mark.y + Math.floor(mark.height / 2))], { env });
    const pressed = await waiting;
    check("guide.show waitForClick ends on the person's click in the viewer and passes it to the app", pressed.ok === true && pressed.data?.clicked?.index === 1 && pressed.data?.delivered === true, why(pressed));
    await call("key", { keys: "Escape" });
  }
  if (process.argv.includes("--click-test")) {
    // A person's own click on the viewer's Stop. The script's own click is not tried: this check is for the person.
    console.log("CLICK STOP: click Stop ONCE in the 'Osseo agents' window with your mouse (10 min).");
    // With one agent selected the viewer stops that agent only; with all of them it sets the shared flag.
    const sessions = path.join(home, "run", "sessions");
    const stopFlag = () => existsSync(path.join(home, "run", "stop.requested")) || (existsSync(sessions) && readdirSync(sessions).some((id) => existsSync(path.join(sessions, id, "stop.requested"))));
    let stopped = false;
    for (let i = 0; i < 1200 && !stopped; i += 1) { await sleep(500); stopped = stopFlag(); }
    check("a real click on the viewer's Stop stops the agent", stopped, "no stop within 10 minutes");
  }
  viewer("stop");
  let gone = false;
  for (let i = 0; i < 20 && !gone; i += 1) { await sleep(500); gone = !/Osseo agents/.test(realScreenTitles()); }
  check("viewer stop closes it", gone);

  // Asking for foreground moves the running session back to the person's screen.
  const switched = await call("status", { placement: "foreground" });
  check("status { placement: foreground } moves the session to the person's screen", switched.data?.placement === "foreground" && (switched.observations ?? []).some((line) => /now works on the person's screen/.test(line)) && !existsSync(path.join(home, "run", "background-display.json")), why(switched));
} catch (error) {
  check("harness", false, error instanceof Error ? error.message : String(error));
} finally {
  await client?.close().catch(() => undefined);
  await sleep(3000);
  check("closing the session removes the background record", !existsSync(path.join(home, "run", "background-display.json")));
  try { rmSync(home, { recursive: true, force: true }); } catch { /* Chrome may still hold the profile for a moment. */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
