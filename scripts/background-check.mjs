#!/usr/bin/env node
/*
 * Background placement on Linux, end to end, through the built server:
 *
 * - a running session moves to background when the agent asks (status { placement }), and back, with no restart;
 *   other sessions and later edits of config.json do not move it;
 * - windows on the person's screen are named and refused with window_on_person_screen;
 * - background browsers use stable profile slots (background-1, ...), so a login is kept for the next session;
 * - a desktop app opens on the background display, gets the keyboard, and is read and driven by number through
 *   its accessibility tree (see, click, type, key, ui.tree), which reaches only the background display's apps;
 * - the agent's browser fills a form there;
 * - nothing appears on the person's screen;
 * - two sessions work on two displays at the same time, and `osseo viewer start` opens a viewer for each.
 *
 *   npm run build && node scripts/background-check.mjs
 *
 * Needs an X session, Xephyr, at-spi2-core, gnome-calculator, gnome-characters and Chrome. It opens only apps that
 * hold no documents: an app on the background display runs as the person and would reopen their files. Opens two small viewer windows for a
 * few seconds. Everything it starts is closed at the end.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.platform !== "linux" || !process.env.DISPLAY) {
  console.log("SKIP  this check needs a Linux X session");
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
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === "" ? "" : `  (${String(detail).slice(0, 600)})`}`);
};
/** Window names on the person's own screen. */
const realTitles = () => { try { return execFileSync("xdotool", ["search", "--onlyvisible", "--name", "."], { encoding: "utf8" }).split("\n").filter(Boolean).map((id) => { try { return execFileSync("xdotool", ["getwindowname", id], { encoding: "utf8" }).trim(); } catch { return ""; } }); } catch { return []; } };
const count = (titles, pattern) => titles.filter((title) => pattern.test(title)).length;

const home = mkdtempSync(path.join(os.tmpdir(), "osseo-bg-check-"));
const config = path.join(home, "config.json");
const writeConfig = (placement) => writeFileSync(config, JSON.stringify({ schemaVersion: 1, execution: { placement }, overlay: { mode: "off" }, approvals: { chat: false }, autoInstallDependencies: false }));
writeConfig("foreground");
const page = path.join(home, "form.html");
writeFileSync(page, `<!doctype html><title>Osseo Background Form</title><label>Name <input id="name"></label><button onclick="document.title='Saved '+document.getElementById('name').value">Save name</button>`);
const env = { ...process.env, OSSEO_HOME: home, OSSEO_CONFIG: config, OSSEO_TOOLS_PROFILE: "full" };
delete env.OSSEO_HOST;

const clients = [];
async function connect(name) {
  const client = new Client({ name, version: "1" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env }));
  clients.push(client);
  const call = async (tool, args = {}) => {
    const reply = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120_000 });
    return JSON.parse(reply.content.find((item) => item.type === "text").text);
  };
  return call;
}
const why = (r) => r.error ? `${r.error.code}: ${r.error.message}` : JSON.stringify({ data: r.data, observations: r.observations }).slice(0, 500);
const records = () => existsSync(path.join(home, "run", "background-displays")) ? readdirSync(path.join(home, "run", "background-displays")).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(path.join(home, "run", "background-displays", name), "utf8")).display) : [];

const before = realTitles();
try {
  const a = await connect("background-check-a");
  const first = await a("status");
  check("session A starts on the person's screen", first.ok === true && !existsSync(path.join(home, "run", "background-display.json")), why(first));

  const switched = await a("status", { placement: "background" });
  check("asking for background moves the running session there", switched.ok === true && switched.data?.placement === "background" && (switched.observations ?? []).some((line) => /now works in the background/.test(line)) && records().length === 1, why(switched));
  const displayA = records()[0];
  const theirs = (() => { try { return execFileSync("xdotool", ["search", "--onlyvisible", "--name", "."], { encoding: "utf8" }).split("\n").filter(Boolean); } catch { return []; } })();
  const listedA = await a("windows");
  check("windows names the person's own windows as out of reach", (listedA.data?.onPersonScreen?.length ?? 0) > 0 && (listedA.observations ?? []).some((line) => /on the person's screen/.test(line)), why(listedA));
  let refusal = { ok: true };
  for (const id of theirs) { refusal = await a("see", { window: id }); if (refusal.error?.code === "window_on_person_screen") break; }
  check("see on a window from the person's screen says it is out of reach", refusal.error?.code === "window_on_person_screen", why(refusal));
  // Hidden: the display draws into an unmapped holder window the window manager never manages.
  // The display is sized to fit the person's work area (at most 1280 wide), so read its real width.
  const displayWidth = (display) => { try { return Number(/dimensions:\s+(\d+)x/.exec(execFileSync("xdpyinfo", ["-display", display], { encoding: "utf8" }))?.[1]); } catch { return -1; } };
  const hostState = (display) => { try { const id = execFileSync("xdotool", ["search", "--name", `^Osseo background desktop ${display}$`], { encoding: "utf8" }).trim().split("\n")[0]; return /IsViewable/.test(execFileSync("xwininfo", ["-id", id], { encoding: "utf8" })) ? "shown" : "_NET_WM_STATE_HIDDEN"; } catch { return "missing"; } };
  // Any managed window naming this display: the holder's title, or Xephyr's own "Xephyr on :N.0" top-level.
  const managed = () => { try { return execFileSync("wmctrl", ["-l"], { encoding: "utf8" }).split("\n").filter((line) => line.includes(`Osseo background desktop ${displayA}`) || line.includes(`Xephyr on ${displayA}.`)).length; } catch { return -1; } };
  check("the background display's own window stays hidden (never mapped, not managed by the window manager)", hostState(displayA) === "_NET_WM_STATE_HIDDEN" && managed() === 0, `${hostState(displayA)} managed=${managed()}`);
  let autoViewer = false;
  for (let i = 0; i < 20 && !autoViewer; i += 1) { await sleep(300); autoViewer = realTitles().includes("Osseo agents"); }
  check("the Osseo agents window opens by itself", autoViewer, JSON.stringify(realTitles().filter((title) => /Osseo/.test(title))));

  const opened = await a("open", { app: "gnome-calculator" });
  check("an app opens on the background display and gets the keyboard", opened.ok === true && /has the keyboard/.test(opened.data?.reason ?? ""), why(opened));
  const list = await a("windows");
  const calc = list.data?.windows?.find((window) => /calculator/i.test(`${window.title} ${window.appName}`));
  check("windows lists it", calc !== undefined, why(list));
  check("it is not on the person's screen", count(realTitles(), /calculator/i) <= count(before, /calculator/i));

  const seen = await a("see", { picture: "none", max: 150 });
  const lines = String(seen.data?.list ?? "");
  check("see reads the app's controls by accessibility, not OCR", seen.ok === true && seen.data?.source !== "ocr" && /button/.test(lines), why(seen));
  const number = (label) => { const line = lines.split("\n").find((item) => item.includes("button") && new RegExp(`"${label}"`).test(item)); return line === undefined ? undefined : Number(/\[(\d+)\]/.exec(line)?.[1]); };
  const seven = number("7");
  const clicked = seven === undefined ? { ok: false, error: { code: "no_button", message: lines.slice(0, 300) } } : await a("click", { n: seven });
  check("click by number works there", clicked.ok === true, why(clicked));
  const keyed = await a("key", { sequence: ["plus", "8", "Return"] });
  check("keys work there", keyed.ok === true, why(keyed));
  await sleep(500);
  const tree = await a("ui.tree", { maxDepth: 14, maxNodes: 400 });
  const treeText = JSON.stringify(tree.data ?? {});
  check("ui.tree works on the background display and reads the result", tree.ok === true && /15/.test(treeText), why(tree));
  check("ui.tree sees only the background display's apps", tree.ok === true && !/gnome-shell|Nautilus|gnome-terminal/i.test(treeText), treeText.slice(0, 300));

  // The rest of the desktop tools, on the background display.
  const found = await a("ui.find", { query: "7", role: "push button" });
  const target = found.data?.candidates?.[0]?.id ?? found.data?.matches?.[0]?.id;
  check("ui.find finds a control there", found.ok === true && target !== undefined, why(found));
  const activated = target === undefined ? { ok: false, error: { code: "no_target", message: "" } } : await a("ui.activate", { elementId: target });
  check("ui.activate presses it", activated.ok === true, why(activated));
  const shot = await a("desktop.screenshot", { outputDir: path.join(home, "shots"), filename: "bg.png", format: "png" });
  check("desktop.screenshot pictures the background display", shot.ok === true && existsSync(String(shot.data?.path ?? "")) && shot.data?.screenshotMetadata?.imageWidth === displayWidth(displayA), why(shot));
  const ocr = await a("vision.find_text_on_screen", { query: "mod" });
  try { execFileSync("cp", [String(shot.data?.path), "/tmp/claude-1000/-home-zfc-Desktop-New-Folder/22bfd693-d1d4-4110-9240-703aca6b07b7/scratchpad/bgshot.png"]); } catch {}
  check("vision.find_text_on_screen reads it", ocr.ok === true && (ocr.data?.matches?.length ?? 0) > 0, why(ocr));
  const outline = await a("screen.read", {});
  check("screen.read reads it", outline.ok === true, why(outline));
  // An app with no documents: an editor would reopen the person's own files (it runs as them, as on their screen).
  const editor = await a("open", { app: "gnome-characters" });
  check("a second app opens there with the keyboard", editor.ok === true && /has the keyboard/.test(editor.data?.reason ?? ""), why(editor));
  await sleep(1_500);
  await a("key", { keys: ["ctrl", "f"] });
  const typed = await a("type", { text: "background" });
  check("type into the focused control", typed.ok === true, why(typed));
  await sleep(500);
  // The search shows its result line once the text is in: wait for that.
  const waited = await a("wait", { text: "No Results", timeoutMs: 8_000 });
  if (waited.ok !== true) { const pic = await a("desktop.screenshot", { outputDir: path.join(home, "shots"), filename: "typed.png", format: "png" }); try { execFileSync("cp", [String(pic.data?.path), "/tmp/claude-1000/-home-zfc-Desktop-New-Folder/22bfd693-d1d4-4110-9240-703aca6b07b7/scratchpad/typed.png"]); } catch {} console.log("NOTE typed:", why(typed)); }
  check("wait sees the text appear", waited.ok === true && waited.data?.matched === true, why(waited));
  const clip = await a("clipboard.set", { text: "from the clipboard" });
  // Reading the clipboard asks the person first, in either placement; the preview shows what it would read.
  const clipBack = await a("clipboard.get", {});
  check("the clipboard works there (the background display's own)", clip.ok === true && (clipBack.ok === true || clipBack.error?.code === "confirmation_required"), `${why(clip)} ${why(clipBack)}`);
  const editorSeen = await a("see", { picture: "none" });
  const scrolled = await a("scroll", { direction: "down", amount: 2 });
  check("scroll works there", scrolled.ok === true, why(scrolled));
  const bounds = editorSeen.data?.window ? (await a("windows")).data?.windows?.find((window) => window.windowId === editorSeen.data.window.id)?.bounds : undefined;
  const dragged = bounds === undefined ? { ok: false, error: { code: "no_window", message: "" } } : await a("drag", { fromX: bounds.x + 60, fromY: bounds.y + 120, toX: bounds.x + 200, toY: bounds.y + 120, space: "screen" });
  check("drag works there", dragged.ok === true, why(dragged));
  const pointer = bounds === undefined ? { ok: false, error: { code: "no_window", message: "" } } : await a("desktop.pointer", { action: "move_mouse", x: bounds.x + 100, y: bounds.y + 100, activeWindow: { windowId: editorSeen.data.window.id } });
  check("desktop.pointer works there", pointer.ok === true, why(pointer));
  const focused = await a("windows", { focus: calc?.windowId });
  check("windows focus switches between the background apps", focused.ok === true, why(focused));
  // A word, not "7": GTK 4 gives no control positions, so the guide finds the label by OCR, which reads words reliably.
  const guide = await a("guide.show", { steps: [{ label: "mod", text: "Press mod" }] });
  const guideState = hostState(displayA);
  check("guide.show brings the agent's desktop forward and marks the control on it", guide.ok === true && !/_NET_WM_STATE_HIDDEN/.test(guideState), `${guideState} ${why(guide)}`);
  await a("guide.clear", {});
  await sleep(500);
  check("guide.clear hides the agent's desktop again", /_NET_WM_STATE_HIDDEN/.test(hostState(displayA)), hostState(displayA));

  const web = await a("open", { url: pathToFileURL(page).href });
  check("the agent's browser opens a page in the background", web.ok === true, why(web));
  const view = await a("see", {});
  const items = String(view.data?.list ?? "");
  const pick = (role, name) => { const line = items.split("\n").find((item) => item.includes(role) && item.includes(name)); return line === undefined ? undefined : Number(/\[(\d+)\]/.exec(line)?.[1]); };
  const field = pick("textbox", "Name") ?? pick("entry", "Name");
  if (field !== undefined) await a("type", { n: field, text: "Ada" });
  const save = pick("button", "Save name");
  const saved = save === undefined ? { ok: false, error: { code: "no_button", message: items.slice(0, 300) } } : await a("click", { n: save });
  // The window's title follows the page's, sometimes more than a second later.
  let titles = [];
  for (let attempt = 0; attempt < 16 && !titles.some((title) => /Saved Ada/.test(title ?? "")); attempt += 1) {
    await sleep(500);
    titles = (await a("windows")).data?.windows?.map((window) => window.title) ?? [];
  }
  check("the agent's browser took the form on the background display", saved.ok === true && titles.some((title) => /Saved Ada/.test(title ?? "")), `${why(saved)} titles=${JSON.stringify(titles)}`);
  check("the browser is not on the person's screen", count(realTitles(), /Osseo Background Form|Saved Ada/) === 0);

  // A second agent: its own session, its own display, at the same time.
  const b = await connect("background-check-b");
  const bFirst = await b("status");
  check("a new session starts on the person's screen even while another works in background", bFirst.data?.placement === "foreground" && records().length === 1, why(bFirst));
  const bStatus = await b("status", { placement: "background" });
  const displays = records();
  check("a second session gets its own background display", bStatus.ok === true && displays.length === 2 && new Set(displays).size === 2, JSON.stringify(displays));
  const bOpened = await b("open", { app: "gnome-calculator" });
  const [aWindows, bWindows] = await Promise.all([a("windows"), b("windows")]);
  check("each agent sees only its own display's windows", bOpened.ok === true && bWindows.data?.windows?.length === 1 && (aWindows.data?.windows?.length ?? 0) >= 2, `a=${aWindows.data?.windows?.length} b=${bWindows.data?.windows?.length}`);
  const [aKey, bKey] = await Promise.all([a("key", { keys: "Escape" }), b("key", { sequence: ["2", "plus", "2", "Return"] })]);
  check("both agents act at the same time", aKey.ok === true && bKey.ok === true, `${why(aKey)} ${why(bKey)}`);

  // One window for every agent (opened by the first agent's server): a tile per display, pictured by one frame loop.
  const viewer = JSON.parse(execFileSync(process.execPath, [CLI, "viewer", "status"], { env, encoding: "utf8" }));
  const activity = readdirSync(path.join(home, "run", "background-displays")).map((name) => JSON.parse(readFileSync(path.join(home, "run", "background-displays", name), "utf8")).activity?.label);
  check("each agent's last action is recorded for its tile (a short label)", activity.length === 2 && activity.every((label) => typeof label === "string" && label.length > 0 && label.length <= 200), JSON.stringify(activity));
  const shown = await (async () => { try { return JSON.parse(execFileSync(process.execPath, [CLI, "viewer", "show", "--display", displayA], { env, encoding: "utf8" })); } catch (error) { return { error: String(error.stdout ?? error) }; } })();
  await sleep(500);
  const shownState = hostState(displayA);
  try { execFileSync(process.execPath, [CLI, "viewer", "hide", "--display", displayA], { env }); } catch { /* checked below */ }
  await sleep(500);
  check("Take control shows the agent's desktop and hides it again", shown.shown === true && !/_NET_WM_STATE_HIDDEN/.test(shownState) && /_NET_WM_STATE_HIDDEN/.test(hostState(displayA)), `${JSON.stringify(shown)} ${shownState}`);
  const pictures = () => displays.filter((display) => existsSync(path.join(home, "run", "viewer", display.replace(/[^A-Za-z0-9-]/g, ""), "frame.png")));
  for (let i = 0; i < 20 && pictures().length < displays.length; i += 1) await sleep(500);
  const slot = (n) => { try { return readFileSync(path.join(home, "run", "background-slots", `${n}.lock`), "utf8"); } catch { return ""; } };
  check("each background session holds its own browser profile slot", slot(1) !== "" && slot(2) !== "" && slot(1) !== slot(2) && existsSync(path.join(home, "browser", "profiles", "background-1")), `${slot(1)} | ${slot(2)}`);
  check("one window shows every agent", viewer.running === true && (viewer.viewers ?? []).length === 1 && viewer.display === "all" && realTitles().includes("Osseo agents"), JSON.stringify(realTitles().filter((title) => /Osseo/.test(title))));
  check("that window gets a picture of each agent's display", pictures().length === displays.length, JSON.stringify(pictures()));
  execFileSync(process.execPath, [CLI, "viewer", "stop"], { env });
  await sleep(1_500);
  rmSync(path.join(home, "run", "viewer.stop"), { force: true });
  // --separate: one window per display instead.
  JSON.parse(execFileSync(process.execPath, [CLI, "viewer", "start", "--separate"], { env, encoding: "utf8" }));
  await sleep(2_500);
  check("viewer start --separate opens one window per display, each named", displays.every((display) => realTitles().includes(`Osseo viewer ${display}`)), JSON.stringify(realTitles().filter((title) => /Osseo viewer/.test(title))));
  execFileSync(process.execPath, [CLI, "viewer", "stop"], { env });

  const back = await a("status", { placement: "foreground" });
  check("asking for foreground moves the session back to the person's screen", back.data?.placement === "foreground" && (back.observations ?? []).some((line) => /now works on the person's screen/.test(line)) && !records().includes(displayA), `${why(back)} records=${JSON.stringify(records())}`);
  check("its profile slot is free again for the next background session", slot(1) === "", slot(1));
  writeConfig("background");
  await sleep(1_200);
  const stays = await a("status");
  check("editing config.json does not move a running session", stays.data?.placement === "foreground", why(stays));
  writeConfig("foreground");
} catch (error) {
  check("harness", false, error instanceof Error ? error.stack : String(error));
} finally {
  for (const client of clients) await client.close().catch(() => undefined);
  await sleep(3_000);
  check("closing the sessions removes every background record", records().length === 0 && !existsSync(path.join(home, "run", "background-display.json")), JSON.stringify(records()));
  try { rmSync(home, { recursive: true, force: true }); } catch { /* Chrome may hold the profile a moment longer. */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
