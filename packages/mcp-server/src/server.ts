import { triggerReplay } from "./replay-trigger.js";
import { existsSync } from "node:fs";
import { claimProfileSlot, releaseProfileSlot } from "./background-slots.js";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { ensurePrivateDirectory } from "@osseo/core";
import { createScreenTools } from "./tools/screen.js";
import { createGuideTools } from "./tools/guide.js";
import { createSeeTool } from "./tools/see.js";
import { createNumberedTools } from "./tools/numbered.js";
import { hiddenToolHint, isDefaultTool, listedTools } from "./tool-profile.js";
import { renderResultText, type OutputVerbosity, type StateHolder } from "./lean-output.js";
import { spawn } from "node:child_process";
import { fileURLToPath,} from "node:url";
import path from "node:path";

/**
 * Guide marks for the Windows viewer: run/viewer/<desktop>/guide.json, which the viewer reads and draws over its
 * picture when the picture is of the marked window. Only the server writes it.
 */
/** The newest click the person made on the viewer's picture (written by `osseo viewer guide-click`). */
function viewerPressFor(osseoDir: string, desktop: string): NonNullable<LinuxAutomation["backgroundGuidePress"]> {
  const slot = desktop.replace(/[^A-Za-z0-9-]/g, "") || "display";
  const file = path.join(osseoDir, "run", "viewer", slot, "guide-click.json");
  return async (since) => {
    try {
      const value = JSON.parse(await readFile(file, "utf8")) as { x?: unknown; y?: unknown; at?: unknown };
      if (typeof value.x !== "number" || typeof value.y !== "number" || typeof value.at !== "number" || value.at < since) return undefined;
      return { x: value.x, y: value.y };
    } catch { return undefined; }
  };
}

function viewerGuideFor(osseoDir: string, desktop: string): NonNullable<LinuxAutomation["backgroundGuide"]> {
  const slot = desktop.replace(/[^A-Za-z0-9-]/g, "") || "display";
  const folder = path.join(osseoDir, "run", "viewer", slot);
  const file = path.join(folder, "guide.json");
  return async (guide) => {
    if (guide === undefined) {
      await rm(file, { force: true });
    } else {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const temporary = `${file}.tmp-${process.pid}`;
      await writeFile(temporary, JSON.stringify({ hwnd: guide.windowId, expiresAt: guide.expiresAt, marks: guide.marks.map((mark) => ({ ...mark.bounds, text: mark.text.slice(0, 200) })) }), { mode: 0o600 });
      await rename(temporary, file);
    }
    // The agents window (all.json) shows every desktop; a window of its own (--separate) shows this one.
    const open = (name: string): Promise<boolean> => readFile(path.join(osseoDir, "run", "viewers", `${name}.json`), "utf8").then(() => true, () => false);
    const viewerOpen = await open("all") || await open(slot);
    return { viewerOpen };
  };
}

/**
 * Background display records. Each session with a background display writes run/background-displays/<session>.json
 * ({"display": ":N", "sessionId"}), so several agents can each work on their own display and the viewer can show
 * them all. run/background-display.json names the newest one, for older viewers; it moves to another session's
 * display when this one closes, and is removed when none is left.
 */
let recordWrites = 0;

/** Removes background records whose display is gone (a server that was killed could not remove its own). */
async function pruneDeadBackgroundRecords(osseoDir: string, own?: { sessionId: string; display: string }): Promise<void> {
  const live = (display: unknown): boolean => typeof display === "string" && (!/^:\d+$/.test(display) || existsSync(`/tmp/.X11-unix/X${display.slice(1)}`));
  // A display number belongs to one live display: a record of another session on the same number is left over from a
  // display that died (its number was handed out again), and would draw a second tile for this one.
  const ownFile = own === undefined ? undefined : `${own.sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120)}.json`;
  const directory = path.join(osseoDir, "run", "background-displays");
  for (const name of (await readdir(directory).catch(() => [] as string[])).filter((entry) => entry.endsWith(".json"))) {
    const file = path.join(directory, name);
    try {
      const record = JSON.parse(await readFile(file, "utf8")) as { display?: unknown };
      if (!live(record.display) || (own !== undefined && name !== ownFile && record.display === own.display)) await rm(file, { force: true });
    } catch { /* Being written. */ }
  }
  const latest = path.join(osseoDir, "run", "background-display.json");
  try { if (!live((JSON.parse(await readFile(latest, "utf8")) as { display?: unknown }).display)) await rm(latest, { force: true }); } catch { /* None. */ }
}

/** What the viewer shows on an agent's tile besides its picture. */
interface TileDetails {
  activity?: { label: string; outcome: "running" | "done" | "failed" | "waiting" | "held"; at: string };
  hostWindowPid?: number;
  /** The agent's stable number (its profile slot): "Agent 1". */
  agent?: number;
  /** The MCP client that drives it, as a person would name it ("Claude Code"). */
  client?: string;
  /** Title of the window it works in on its display (the page title for the agent's browser). */
  windowTitle?: string;
  since?: string;
}

const CLIENT_NAMES: Array<[RegExp, string]> = [
  [/claude[-_ ]?code|^claude$/i, "Claude Code"],
  [/codex/i, "Codex"],
  [/opencode/i, "opencode"],
  [/copilot/i, "Copilot"],
  [/visual studio code|^vscode/i, "VS Code"],
  [/cursor/i, "Cursor"],
  [/gemini/i, "Gemini CLI"]
];

/** A client name from the MCP handshake, as the person knows it; unknown names are kept, shortened. */
export function friendlyClientName(name: string | undefined): string | undefined {
  if (name === undefined || name.trim() === "") return undefined;
  for (const [pattern, label] of CLIENT_NAMES) if (pattern.test(name)) return label;
  return name.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 32) || undefined;
}

/**
 * Windows refuses to replace or remove a file while another process has it open without delete sharing (an
 * antivirus scan, the viewer): try again for a moment.
 */
async function whenUnlocked(action: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await action(); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function writeBackgroundRecord(osseoDir: string, sessionId: string, display: string | undefined, details: TileDetails = {}): Promise<void> {
  const directory = path.join(osseoDir, "run", "background-displays");
  const own = path.join(directory, `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120)}.json`);
  const latest = path.join(osseoDir, "run", "background-display.json");
  const write = async (file: string, value: unknown): Promise<void> => {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    // Writes may overlap (a call's start and end), so each has its own temporary file.
    const temporary = `${file}.tmp-${process.pid}-${(recordWrites += 1)}`;
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: "utf8", mode: 0o600 });
    try { await whenUnlocked(() => rename(temporary, file)); } catch (error) { await rm(temporary, { force: true }); throw error; }
  };
  if (display !== undefined) {
    // The viewer shows `activity` under the agent's tile: a short public label (as on the task card), never typed text.
    // hostWindowPid: the hidden display's holder window, which `osseo viewer show|hide` signals (Take control).
    const known = Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined));
    await write(own, { display, sessionId, ...known });
    if (details.activity === undefined) await write(latest, { display });
    return;
  }
  await whenUnlocked(() => rm(own, { force: true }));
  const others = await readdir(directory).catch(() => [] as string[]);
  for (const name of others.filter((entry) => entry.endsWith(".json"))) {
    try {
      const other = JSON.parse(await readFile(path.join(directory, name), "utf8")) as { display?: unknown };
      if (typeof other.display === "string") { await write(latest, { display: other.display }); return; }
    } catch { /* A record being written; try the next. */ }
  }
  await rm(latest, { force: true });
}
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  ACTION_CARD_PAUSE_PREFIX,
  createBaseCapabilityRegistry,
  createSessionId,
  JsonlAuditLogger,
  listConfirmations,
  readHandoff,
  JsonlFailureLog,
  failureLogPath,
  JsonlTraceLogger,
  loadOsseoConfig,
  ensurePolicyFile,
  describeDesktopPlatform,
  setUserBlockedApps,
  summarizeForLog,
  readRunState,
  toolFailure,
  removeSessionRunState,
  laneSessionId,
  writeSessionRecord,
  takeSessionPlacementRequest,
  readAttention,
  requestPause,
  clearPause,
  requestStop,
  clearActiveTaskApproval,
  writeActivityStatus,
  OSSEO_VERSION,
  type ActivityStatusOutcome,
  type OsseoConfig,
  type AuditLogger,
  type CapabilityRegistry,
  type RuntimePolicy,
  type ToolResult
} from "@osseo/core";
import {
  checkLinuxDependency,
  captureLinuxScreenshot,
  captureLinuxWindowFast,
  clickLinuxDesktop,
  copyLinuxFile,
  deleteLinuxPath,
  performLinuxPointerAction,
  moveLinuxFile,
  detectLinuxApp,
  ensureLinuxDir,
  findLinuxAccessibilityElements,
  readLinuxTextAtPoint,
  focusLinuxAccessibilityElement,
  focusLinuxWindow,
  getLinuxActiveWindow,
  getLinuxScreenGeometry,
  waitForPointerPress,
  getLinuxActiveWindowBounds,
  getLinuxWindowFrameExtents,
  getLinuxAccessibilityTree,
  getLinuxAppStrategy,
  getLinuxDesktopCapabilities,
  getLinuxSystemInfo,
  inspectLinuxAccessibilityElement,
  invokeLinuxAccessibilityAction,
  linuxFileExists,
  listLinuxWindows,
  listInstalledLinuxApps,
  listLinuxDirectory,
  openLinuxApp,
  openLinuxUrl,
  clearWindowListCache,
  getLinuxClipboard,
  setLinuxClipboard,
  readLinuxFile,
  probeLinuxSandboxSupport,
  runSafeLinuxCommand,
  sendLinuxHotkey,
  setLinuxAccessibilityValue,
  typeLinuxText,
  writeLinuxFile,
  analyzeLinuxImage,
  readUserIdleMs,
  getBrowserSession,
  closeBrowserSession,
  closePythonWorkersFor,
  openLinuxAppInBackground,
  chromeBackgroundEnvironment,
  chromeWindowArgs,
  startBackgroundDisplay,
  PortalSession,
  createPortalDesktop,
  shouldUseWaylandPortal
} from "@osseo/os-linux";
import { OVERLAY_FRAME_THICKNESS } from "./frame-trim.js";
import { WindowsHelperProcess, createWindowsDesktop, openWindowsUrl, toTesseractTsv, openAndRaise, createWindowsTransport, createHiddenDesktop, launchCommand, type HiddenDesktop, type OcrReply } from "@osseo/os-windows";
import { createOverlayRenderer, sweepOrphanedOverlayRenderers, VisualSurfaceCoordinator, WindowsOverlayRenderer, windowsOverlayEnabled, type OverlayRenderer } from "@osseo/app-overlay";
import { pruneScreenshots } from "./screenshot-retention.js";
import type { OsseoMcpContext, LinuxAutomation } from "./context.js";
import { createDesktopTools } from "./tools/desktop.js";
import { createAppTools } from "./tools/app.js";
import { createUiTools } from "./tools/ui.js";
import { createClipboardTools } from "./tools/clipboard.js";
import { createBrowserTools } from "./tools/browser.js";
import { createOwnBrowserTools } from "./tools/own-browser.js";
import { createWorkflowTools } from "./tools/workflow.js";
import { createMemoryTools } from "./tools/memory.js";
import { createPushNotifier } from "./push-notify.js";
import { createComputerTools } from "./tools/computer.js";
import { createFileTools } from "./tools/file.js";
import { createShellTools } from "./tools/shell.js";
import { createSystemTools } from "./tools/system.js";
import { createWindowTools } from "./tools/window.js";
import { createVisionTools } from "./tools/vision.js";
import { createTaskTools } from "./tools/tasks.js";
import { createAgentTools } from "./tools/agent.js";
import { applyProductionExecutionMetadata, materializeToolDefinitions, toolCapabilities } from "./tool-metadata.js";
import { listResourceEntries, readResource } from "./resources.js";
import { runTool, type AnyOsseoToolDefinition } from "./tool-runner.js";
import { ToolActionOverlay } from "./action-overlay.js";
import { HostAttention } from "./host-attention.js";
import { inputGuardPath } from "./input-guard.js";
import { bootstrapRequirements } from "./requirements-bootstrap.js";
import { ActionTimeline } from "./action-timeline.js";
import { HandoffOverlay } from "./handoff-overlay.js";
import { AttentionChime, attentionSoundEnabled } from "./attention-chime.js";
import { ApprovalOverlay } from "./approval-overlay.js";
import { askInChatDetailed, type ElicitFn } from "./chat-approval.js";
import { TaskActivityOverlay } from "./task-overlay.js";
import { shouldShowActionCard, shouldShowActivityCard } from "./activity.js";

const SERVER_VERSION = OSSEO_VERSION;
/** Most lanes (background displays) one session may drive at once. */
const MAX_LANES = 4;
/** The tools that take `lane`: everything that looks at or acts in one display. */
const LANE_TOOLS = new Set(["see", "click", "type", "key", "scroll", "drag", "open", "windows", "wait", "steps"]);
const LANE_PROPERTY = {
  type: "integer",
  minimum: 1,
  maximum: MAX_LANES,
  description: "Background only: display 1-4 (default 1). Lanes run in parallel; keep one lane per job."
} as const;
/** The listed schema of a lane tool, with `lane` added (the server takes it off before the tool sees the call). */
function withLane(name: string, schema: unknown): unknown {
  if (!LANE_TOOLS.has(name) || schema === null || typeof schema !== "object") return schema;
  const object = schema as { properties?: Record<string, unknown> };
  return { ...object, properties: { ...(object.properties ?? {}), lane: LANE_PROPERTY } };
}
const ACTION_PAUSE_REASON = ACTION_CARD_PAUSE_PREFIX;

const SERVER_INSTRUCTIONS =
  "Osseo is a universal local automation host. It provides desktop automation, file operations, shell commands, vision/OCR, and window management. Use GUI click/type as fallback when policy allows. Routine local actions execute directly. Consequential actions such as external sends/uploads, deletes, private-data reads, and financial effects require an exact dry-run preview and single-use confirmation token. Stop, takeover, and pause flags halt new state-changing calls. For fast decisions, inspect once, act, then verify; avoid repeating unchanged discovery.";

const DESKTOP_INSTRUCTIONS =
  "Osseo gives an agent a permissioned body on a real computer. Loop: see (numbered list of what is on screen), act by number with click, type, key, scroll or drag, then see again. For web tasks open a url in the agent's own browser. Use guide.show for sensitive apps and ask for logins. Sends, uploads, deletes and payments return confirmation_required: repeat the same call with the confirmationToken after the person approves. Stop, takeover and pause flags halt actions. Work happens on the person's screen unless they ask for background work: then call status { placement: \"background\" } for this session only. In background, independent jobs can run at the same time: give each a lane (lane: 2, 3 or 4 on open, see, click, type, key...) and send those calls together.";

let lastApprovalSignalAt = 0;
let lastOverlaySignalAt = 0;

function activitySummary(tool: AnyOsseoToolDefinition, input: unknown): string {
  try {
    const summary = typeof tool.inputSummary === "function" ? tool.inputSummary(input) : tool.inputSummary;
    return summarizeForLog(summary) || "Computer action";
  } catch {
    return "Computer action";
  }
}

/**
 * The line under an agent's card in the viewer: what it does, a little more precisely than the card label (the page's
 * host, the app's name, key names, a direction), and never typed text. The viewer shows the agent's screen anyway.
 */
export function tileActionLabel(toolName: string, input: unknown, fallback: string): string {
  const value = (input ?? {}) as Record<string, unknown>;
  const text = (key: string): string | undefined => (typeof value[key] === "string" && (value[key] as string).trim() !== "" ? (value[key] as string).trim() : undefined);
  const name = toolName.replace(/^mcp__[^_]+__/, "");
  if ((name === "open" || name === "browser.open" || name === "app.open_url") && text("url") !== undefined) {
    try { return `Open ${new URL(text("url")!).hostname.replace(/^www\./, "")}`; } catch { return "Open a page"; }
  }
  if ((name === "open" || name === "app.open") && (text("app") ?? text("appName")) !== undefined) return `Open ${(text("app") ?? text("appName"))!.slice(0, 40)}`;
  if (name === "see" || name === "desktop.screenshot" || name === "screen.read") return "Look at the screen";
  if (name === "key" || name === "desktop.hotkey") {
    const keys = value.sequence ?? value.keys;
    const words = (Array.isArray(keys) ? keys : [keys]).filter((key): key is string => typeof key === "string" && /^[A-Za-z0-9_+\- ]{1,30}$/.test(key));
    return words.length === 0 ? "Press keys" : `Press ${words.slice(0, 4).join(", ")}`;
  }
  if (name === "scroll" && text("direction") !== undefined) return `Scroll ${text("direction")}`;
  if (name === "type" || name === "desktop.type_text") return "Type text";
  if (name === "wait") return text("window") !== undefined ? "Wait for a window" : "Wait for the page";
  return fallback;
}

function activityOutcome(result: ToolResult): ActivityStatusOutcome {
  if (result.ok) return "ok";
  if (result.error?.code === "confirmation_required") return "approval_required";
  if (["emergency_stop_requested", "human_takeover_active", "pause_requested", "safety_blocked"].includes(result.error?.code ?? "")) return "halted";
  return "error";
}

function recordActivity(
  osseoDir: string,
  sessionId: string,
  mode: "always" | "on_change" | "off",
  tool: string,
  phase: "started" | "finished",
  actionOverlay: ToolActionOverlay,
  outcome?: ActivityStatusOutcome
): void {
  try {
    const snapshot = actionOverlay.snapshot();
    const rawError = snapshot.lastRenderError
      ?? (snapshot.showTimedOut ? "overlay_show_timeout" : undefined)
      ?? (snapshot.hidden ? "overlay_hidden_by_operator" : undefined)
      ?? (snapshot.started && !snapshot.visible ? "overlay_not_visible" : undefined);
    const error = rawError === undefined ? undefined : rawError.replace(/\s+/g, " ").trim().slice(0, 200) || "overlay_render_failed";
    void writeActivityStatus(osseoDir, {
      schemaVersion: 1,
      sessionId: sessionId.slice(0, 200) || "session_unknown",
      mode,
      tool: tool.slice(0, 200) || "unknown_tool",
      phase,
      ...(outcome === undefined ? {} : { outcome }),
      overlay: {
        started: snapshot.started,
        visible: snapshot.visible,
        ...(error === undefined ? {} : { error }),
        ...(snapshot.showTimedOut ? { timedOut: true } : {})
      },
      updatedAt: new Date().toISOString()
    }).catch(() => undefined);
  } catch {
    /* Activity status is diagnostics only. */
  }
}

function signalApprovalRequired(): void {
  const now = Date.now();
  if (now - lastApprovalSignalAt < 5_000) return;
  lastApprovalSignalAt = now;
  try {
    const child = spawn("notify-send", [
      "-a", "Osseo",
      "-u", "normal",
      "Osseo approval required",
      "Open the Osseo card or run: osseo confirmations"
    ], { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* Desktop notifications are best effort. */
  }
}

function signalOverlayUnavailable(): void {
  const now = Date.now();
  if (now - lastOverlaySignalAt < 5_000) return;
  lastOverlaySignalAt = now;
  try {
    const child = spawn("notify-send", [
      "-a", "Osseo",
      "-u", "low",
      "Osseo overlay unavailable",
      "The action continued. Run: osseo overlay status"
    ], { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
  }
}

/** A guard paused the agent: one persistent desktop notification carrying the exact command that resumes it. */
function signalSelfPause(reason: string): void {
  try {
    const child = spawn("notify-send", ["-a", "Osseo", "-u", "critical", "-t", "0", "Osseo paused itself", `${reason.slice(0, 180)} Resume: osseo agent resume`], { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* Desktop notifications are best effort. */
  }
}

export interface OsseoServerOptions {
  config?: OsseoConfig;
  policy?: RuntimePolicy;
  registry?: CapabilityRegistry;
  logger?: AuditLogger;
  trace?: import("@osseo/core").ToolTraceLogger;
  sessionId?: string;
  linux?: LinuxAutomation;
  /** Host service only: a renderer owned by the host and shared by its sessions. Never closed from here (closing a proxy is a no-op). */
  overlayRenderer?: OverlayRenderer;
}

/** A tool may attach an image under data.inlineImage. It goes to the client as image content, never into the JSON text. */
function toMcpToolResult(result: ToolResult, verbosity: OutputVerbosity, stateHolder: StateHolder): {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError: boolean;
} {
  const inline = (result.data as { inlineImage?: { data: string; mimeType: string } } | null | undefined)?.inlineImage;
  const shown: ToolResult = inline === undefined
    ? result
    : { ...result, data: { ...(result.data as object), inlineImage: { mimeType: inline.mimeType, bytes: inline.data.length } } as ToolResult["data"] };
  return {
    content: [
      { type: "text", text: renderResultText(shown, verbosity, stateHolder) },
      ...(inline === undefined ? [] : [{ type: "image" as const, data: inline.data, mimeType: inline.mimeType }])
    ],
    isError: !result.ok
  };
}

export async function createOsseoMcpServer(options: OsseoServerOptions = {}): Promise<{
  server: Server;
  context: OsseoMcpContext;
  closeResources: () => Promise<void>;
}> {
  const config = options.config ?? (await loadOsseoConfig());
  // The last state fingerprint this session reported, so an unchanged state is not repeated.
  const resultState: StateHolder = {};
  setUserBlockedApps(config.blockedApps ?? []);
  // Desktop commands run with this as their working directory; on a fresh install it may not exist yet.
  // Owner-only: mode 0700 on POSIX, an access list (icacls) on Windows where file modes do nothing.
  await ensurePrivateDirectory(config.osseoDir).catch(() => undefined);
  // The commented default policy.toml, written once and never over an existing file.
  await ensurePolicyFile(config.osseoDir).catch(() => undefined);
  // Not awaited: tidying old captures must never slow or stop a session's start.
  void pruneScreenshots(config.osseoDir, config.screenshots?.retentionDays ?? 7).catch(() => undefined);
  const sessionId = options.sessionId ?? createSessionId();
  // Background placement: all desktop work happens on a nested display (Linux) or a hidden desktop (Windows).
  // If it cannot start, fail loudly: quietly acting on the person's screen is what they asked to avoid.
  // config.json gives only the starting placement; a running session changes its own with `status { placement }`,
  // and no other session moves with it.
  let backgroundDisplay: Extract<Awaited<ReturnType<typeof startBackgroundDisplay>>, { ok: true }> | undefined;
  let hiddenDesktop: HiddenDesktop | undefined;
  // Desktop commands read env from this object on every call, so switching placement only changes it.
  const desktopContext: { osseoDir: string; env?: NodeJS.ProcessEnv } = { osseoDir: config.osseoDir };
  // A stable profile slot keeps background logins between sessions (background-slots.ts).
  let profileSlot: number | undefined;
  const backgroundProfile = (): string => profileSlot !== undefined ? `background-${profileSlot}` : `agent-background-${(backgroundDisplay?.display ?? hiddenDesktop?.name ?? "").replace(/[^A-Za-z0-9-]/g, "")}`;
  const executionNow: { backgroundWindow?: "hidden" | "visible"; backgroundViewer?: boolean } = { ...config.execution };
  /** Background placement: the agents are watched in the viewer, so the side panel and action cards stay away. */
  const cardsQuiet = (): boolean => backgroundDisplay !== undefined || hiddenDesktop !== undefined;
  // The viewer's tile line, written in call order (a call's start never lands after its end).
  let tileWrites: Promise<void> = Promise.resolve();
  let clientLabel: string | undefined;
  let backgroundSince: string | undefined;
  let lastWindowTitle: string | undefined;
  const tileDetails = (activity?: TileDetails["activity"]): TileDetails => ({
    ...(activity === undefined ? {} : { activity }),
    ...(backgroundDisplay?.hostWindowPid === undefined ? {} : { hostWindowPid: backgroundDisplay.hostWindowPid }),
    ...(profileSlot === undefined ? {} : { agent: profileSlot }),
    ...(clientLabel === undefined ? {} : { client: clientLabel }),
    ...(lastWindowTitle === undefined ? {} : { windowTitle: lastWindowTitle }),
    ...(backgroundSince === undefined ? {} : { since: backgroundSince })
  });
  const writeTile = (display: string | undefined, activity: { label: string; outcome: "running" | "done" | "failed" | "waiting" | "held"; at: string }, readTitle = false): void => {
    if (display === undefined) return;
    tileWrites = tileWrites.then(async () => {
      if ((backgroundDisplay?.display ?? hiddenDesktop?.name) !== display) return;
      if (readTitle) {
        // The window the agent works in, read on its own display after the call (a few ms, background only).
        const active = await Promise.race([context.linux.getActiveWindow().catch(() => undefined), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 400))]);
        const title = active?.activeWindow?.title?.trim();
        if (title !== undefined && title !== "") lastWindowTitle = title.slice(0, 120);
      }
      await writeBackgroundRecord(config.osseoDir, sessionId, display, tileDetails(activity));
    }).catch(() => undefined);
  };
  const releaseSlot = (): void => {
    if (profileSlot !== undefined) { try { releaseProfileSlot(config.osseoDir, sessionId, profileSlot); } catch { /* A leftover lock frees itself when this process ends. */ } }
    profileSlot = undefined;
  };
  const backgroundDockShare = (): number => (config.overlay?.layout ?? "dock") === "dock" && (config.overlay?.dockReserveSpace ?? true)
    ? (config.overlay?.dockWidthPercent ?? 18) / 100 : 0;
  const startBackground = async (): Promise<void> => {
    if (options.linux !== undefined) return;
    profileSlot = claimProfileSlot(config.osseoDir, sessionId);
    if (process.platform === "win32") {
      try {
        hiddenDesktop = createHiddenDesktop();
      } catch (error) {
        releaseSlot();
        throw new Error(`background_display_unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
      backgroundSince = new Date().toISOString();
      lastWindowTitle = undefined;
      await writeBackgroundRecord(config.osseoDir, sessionId, hiddenDesktop.name, tileDetails()).catch(() => undefined);
      if (executionNow.backgroundViewer !== false) openAgentsViewer();
      return;
    }
    // Leave room for the side dock (another session's, or the renderer a guide starts, which reserves it even with
    // cards off), so the desktop still fits when the person brings it up.
    const started = await startBackgroundDisplay({ hidden: executionNow.backgroundWindow !== "visible", reserveWidthFraction: backgroundDockShare() });
    if (!started.ok) releaseSlot();
    if (!started.ok) throw new Error(`background_display_unavailable: ${started.reason}`);
    backgroundDisplay = started;
    desktopContext.env = started.env;
    await pruneDeadBackgroundRecords(config.osseoDir, { sessionId, display: started.display }).catch(() => undefined);
    // The viewer reads this to find the display; it holds only the display name.
    backgroundSince = new Date().toISOString();
    lastWindowTitle = undefined;
    await writeBackgroundRecord(config.osseoDir, sessionId, started.display, tileDetails()).catch(() => undefined);
    if (executionNow.backgroundViewer !== false) openAgentsViewer();
  };
  /**
   * The one window that shows every agent working in the background (`osseo viewer start`, the grid). Started
   * detached from the sibling CLI on the person's own display; it refuses to start twice, so each agent's server
   * may ask. The server never imports the CLI.
   */
  const openAgentsViewer = (): void => {
    if (process.env.NODE_ENV === "test" || options.linux !== undefined || (process.platform !== "linux" && process.platform !== "win32")) return;
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "osseo-cli", "dist", "index.js");
    if (!existsSync(cli)) return;
    try {
      // One window for every agent (`viewer start`); asking again while it is open does nothing.
      const child = spawn(process.execPath, [cli, "viewer", "start"], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, OSSEO_HOME: config.osseoDir } });
      child.on("error", () => undefined);
      child.unref();
    } catch { /* The viewer is a convenience; the agents work without it. */ }
  };
  const stopBackground = async (): Promise<void> => {
    if (backgroundDisplay === undefined && hiddenDesktop === undefined) return;
    await closeBrowserSession(config.osseoDir, backgroundProfile());
    if (backgroundDisplay !== undefined) {
      const display = backgroundDisplay;
      backgroundDisplay = undefined;
      delete desktopContext.env;
      closePythonWorkersFor(display.display);
      await display.stop().catch(() => undefined);
    }
    if (hiddenDesktop !== undefined) {
      const hidden = hiddenDesktop;
      hiddenDesktop = undefined;
      hidden.close();
    }
    await tileWrites;
    await writeBackgroundRecord(config.osseoDir, sessionId, undefined).catch(() => undefined);
    releaseSlot();
  };
  if (config.execution?.placement === "background") await startBackground();
  const registry = options.registry ?? createBaseCapabilityRegistry();
  const logger = options.logger ?? new JsonlAuditLogger(config.logFile);
  const failureLog = new JsonlFailureLog(failureLogPath(config.logFile));
  const trace = options.trace ?? (process.env.OSSEO_TRACE === "1"
    ? new JsonlTraceLogger(path.join(
        config.osseoDir,
        "logs",
        "traces",
        `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120)}.jsonl`
      ))
    : undefined);
  const policy = options.policy ?? config.policy;
  const activityMode = config.overlay?.mode ?? "always";
  // The rail is a dock-style layout: it holds the same strut and the same timeline and bottom cards.
  const dockLayout = (config.overlay?.layout ?? "dock") === "dock" || config.overlay?.layout === "rail";
  const actionPill = config.overlay?.actionPill ?? !dockLayout;
  const pillAutoHideMs = config.overlay?.pillAutoHideMs ?? 30_000;
  const requestedRenderer = config.overlay?.rendererMode ?? config.overlayRendererMode ?? "auto";
  // Opt-in Windows overlay (WPF, OSSEO_WINDOWS_OVERLAY=1). Every other platform and mode keeps the renderer factory.
  const windowsOverlay = describeDesktopPlatform().os === "windows" && windowsOverlayEnabled(process.env, config.overlay?.windows) && (requestedRenderer === "auto" || requestedRenderer === "gtk3-native");
  const overlayVisual = {
    layout: config.overlay?.layout ?? "dock",
    dockSide: config.overlay?.dockSide ?? "right",
    dockWidthPercent: config.overlay?.dockWidthPercent ?? 18,
    dockReserveSpace: config.overlay?.dockReserveSpace ?? true,
    allowSyntheticControl: config.overlay?.allowSyntheticControl ?? false,
    maxWidth: config.overlay?.maxWidth ?? 520
  };
  const overlay = new VisualSurfaceCoordinator(options.overlayRenderer ?? (windowsOverlay ? new WindowsOverlayRenderer({ osseoDir: config.osseoDir, sessionId, visual: overlayVisual }) : createOverlayRenderer(requestedRenderer, {
    sessionId,
    inputGuardPath: inputGuardPath(config.osseoDir),
    visual: overlayVisual
  })), { sessionId }, { reducedMotion: config.overlay?.reducedMotion ?? false });
  let taskActivity: TaskActivityOverlay | undefined;
  // Injected Linux automation means a test or embedded host; never drive the real desktop then.
  const hostAttention = options.linux === undefined ? new HostAttention(config.osseoDir) : undefined;
  // A soft chime repeats while an approval or a hand-off waits for the person, until it is answered (max 5 minutes).
  const attentionChime = options.linux === undefined && process.env.NODE_ENV !== "test"
    ? new AttentionChime({ osseoDir: config.osseoDir, enabled: attentionSoundEnabled(config), ...(config.attention?.soundIntervalMs === undefined ? {} : { intervalMs: config.attention.soundIntervalMs }) })
    : undefined;
  if (options.linux === undefined && process.env.NODE_ENV !== "test") {
    void bootstrapRequirements(config.osseoDir, config.autoInstallDependencies !== false).catch(() => undefined);
  }
  const actionOverlay = new ToolActionOverlay(overlay, {
    widgetId: `osseo-action-${sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120)}`,
    // Dock layout: the action status is a bottom card inside the dock, so it never covers the work area.
    placement: actionPill ? "top_center" : dockLayout ? "bottom_right" : config.overlay?.preferredPosition ?? "top_right",
    persistent: actionPill || dockLayout ? pillAutoHideMs <= 0 : config.overlay?.persistent ?? true,
    autoHideMs: actionPill || dockLayout ? pillAutoHideMs : config.overlay?.autoHideMs ?? 15_000,
    compact: actionPill,
    frame: config.overlay?.frame ?? true,
    ...(config.overlay?.frameIdleMs === undefined ? {} : { frameIdleMs: config.overlay.frameIdleMs }),
    // Nested-display coordinates mean nothing on the real screen.
    targetRing: backgroundDisplay === undefined && (config.overlay?.targetRing ?? true),
    targetRingLeadMs: config.overlay?.targetRingLeadMs ?? 150,
    targetRingDurationMs: config.overlay?.targetRingDurationMs ?? 600,
    onPause: async () => { await requestPause(config.osseoDir, ACTION_PAUSE_REASON); },
    onResume: async () => {
      const state = await readRunState(config.osseoDir);
      if (state.pause.requested && state.pause.reason?.startsWith(ACTION_CARD_PAUSE_PREFIX) === true) await clearPause(config.osseoDir);
    },
    onStop: async () => {
      await requestStop(config.osseoDir, "Stop requested from the Osseo action card");
      await clearActiveTaskApproval(config.osseoDir);
      await taskActivity?.operatorStopped();
    },
    isPaused: async () => (await readRunState(config.osseoDir)).pause.requested,
    // Keep the action card, its frame and ring up between actions while an explicit task is open.
    holdVisible: () => taskActivity?.hasOpenTask() === true
  });
  const actionTimeline = activityMode !== "off" && dockLayout && config.overlay?.timeline !== false
    ? new ActionTimeline(overlay, {
      sessionId: sessionId.replace(/[^A-Za-z0-9._-]/g, "_"),
      quiet: () => cardsQuiet(),
      readAlerts: async () => {
        const [state, attention] = await Promise.all([readRunState(config.osseoDir), readAttention(config.osseoDir)]);
        // Only approvals hold the timeline open; "done" and "idle" just raise the terminal.
        const approval = attention !== undefined && (attention.reason === "permission" || attention.reason === "confirmation");
        return {
          stopped: state.stop.requested,
          paused: state.pause.requested,
          ...(approval ? { attention: { source: attention.source, reason: attention.reason } } : {})
        };
      }
    })
    : undefined;
  const pushNotify = createPushNotifier(config.notifications?.pushUrl);
  const approvalOverlay = activityMode !== "off" && options.linux === undefined
    ? new ApprovalOverlay(overlay, { osseoDir: config.osseoDir, sessionId })
    : undefined;
  const handoffOverlay = activityMode !== "off" && options.linux === undefined
    ? new HandoffOverlay(overlay, {
      osseoDir: config.osseoDir,
      sessionId: sessionId.replace(/[^A-Za-z0-9._-]/g, "_"),
      notify: (summary, body) => {
        void pushNotify("handoff");
        void hostAttention?.bringHostForward();
        attentionChime?.start(async () => (await readHandoff(config.osseoDir)).active);
        try {
          const child = spawn("notify-send", ["-a", "Osseo", "-u", "normal", summary, body.slice(0, 200)], { stdio: "ignore", detached: true });
          child.on("error", () => undefined);
          child.unref();
        } catch { /* Desktop notifications are best effort. */ }
      }
    })
    : undefined;
  if (process.env.NODE_ENV !== "test") sweepOrphanedOverlayRenderers();
  if (activityMode !== "off") {
    taskActivity = new TaskActivityOverlay({
      manager: overlay,
      osseoDir: config.osseoDir,
      sessionId,
      placement: "bottom_right",
      persistent: config.overlay?.persistent ?? true,
      ...(config.overlay?.persistent === false ? { autoHideMs: config.overlay?.autoHideMs ?? 15_000 } : {}),
      // Task finished: close the action card, the dock history, and hand focus back to the assistant.
      onFinished: async (task) => {
        await actionOverlay.dismiss().catch(() => undefined);
        await actionTimeline?.reset().catch(() => undefined);
        await hostAttention?.bringHostForward().catch(() => undefined);
        // Opt-in: build the replay in a detached CLI process; never blocks or fails the task.
        triggerReplay({ enabled: config.replay?.onTaskFinish === true, taskId: task.taskId, serverDir: path.dirname(fileURLToPath(import.meta.url)) });
      }
    });
    if (process.env.NODE_ENV !== "test") await overlay.prewarm();
    await taskActivity.initialize();
    // `overlay.frame: "always"`: the quiet gray edge frame is up for as long as this server runs.
    if (config.overlay?.frame === "always" && process.env.NODE_ENV !== "test" && options.linux === undefined) void actionOverlay.startFrame().catch(() => undefined);
  }
  const platformReport = describeDesktopPlatform();
  // On Windows the desktop methods come from the PowerShell helper; files, shell and the browser stay as they are.
  const windowsHelper = options.linux === undefined && platformReport.os === "windows" ? new WindowsHelperProcess({ osseoDir: config.osseoDir }) : undefined;
  // Opt-in (OSSEO_WAYLAND_PORTAL=1) on a Wayland session: input and screenshots go through the RemoteDesktop and
  // ScreenCast portals after one consent, whenever no background display is in use. Tests that inject linux skip it.
  const waylandPortal = options.linux === undefined && windowsHelper === undefined && shouldUseWaylandPortal(process.env)
    ? new PortalSession()
    : undefined;
  /** The desktop for the current placement. Rebuilt when the placement changes (syncPlacement). */
  /** The placement a desktop is built for: the session's own (main) or a lane's (one more background display). */
  interface PlacementState { backgroundDisplay: typeof backgroundDisplay; hiddenDesktop: HiddenDesktop | undefined; desktopContext: typeof desktopContext; profile: () => string }
  const mainPlacement = (): PlacementState => ({ backgroundDisplay, hiddenDesktop, desktopContext, profile: backgroundProfile });
  const makeLinux = (): LinuxAutomation => makeLinuxFor(mainPlacement());
  const makeLinuxFor = (bg: PlacementState): LinuxAutomation => {
    const { backgroundDisplay, hiddenDesktop, desktopContext } = bg;
    const backgroundProfile = bg.profile;
    if (options.linux !== undefined) return options.linux;
    const baseLinux: LinuxAutomation = {
      ...(platformReport.os !== "linux" && platformReport.os !== "windows" ? { unsupportedPlatform: platformReport.guidance[0] ?? "This operating system has no desktop adapter." } : {}),
      ...(backgroundDisplay === undefined ? hiddenDesktop === undefined ? {} : { backgroundDisplay: hiddenDesktop.name, backgroundAccessibility: true, backgroundGuide: viewerGuideFor(config.osseoDir, hiddenDesktop.name), backgroundGuidePress: viewerPressFor(config.osseoDir, hiddenDesktop.name) } : { backgroundDisplay: backgroundDisplay.display, backgroundAccessibility: backgroundDisplay.accessibility, backgroundOrigin: backgroundDisplay.hostOrigin, backgroundReveal: backgroundDisplay.showHost, backgroundConceal: backgroundDisplay.hideHost }),
      getSystemInfo: () => getLinuxSystemInfo(config, registry),
      checkDependency: (input) => checkLinuxDependency(input),
      detectApp: (input) => detectLinuxApp(input, policy, desktopContext),
      listInstalledApps: (input) => listInstalledLinuxApps(input),
      openApp: (input) => backgroundDisplay === undefined ? openLinuxApp(input, policy, desktopContext) : openLinuxAppInBackground(input, policy, desktopContext, backgroundProfile()),
      openUrl: (input) => openLinuxUrl(input, desktopContext),
      getAppStrategy: (input) => getLinuxAppStrategy(input, policy),
      runSafeCommand: (input) => runSafeLinuxCommand(input),
      writeFile: (input) => writeLinuxFile(input, desktopContext),
      readFile: (input) => readLinuxFile(input, desktopContext),
      fileExists: (input) => linuxFileExists(input, desktopContext),
      listDirectory: (input) => listLinuxDirectory(input, desktopContext),
      ensureDir: (input) => ensureLinuxDir(input, desktopContext),
      copyFile: (input) => copyLinuxFile(input, desktopContext),
      moveFile: (input) => moveLinuxFile(input, desktopContext),
      deletePath: (input) => deleteLinuxPath(input, desktopContext),
      getDesktopCapabilities: () => getLinuxDesktopCapabilities(desktopContext),
      getActiveWindow: () => getLinuxActiveWindow(desktopContext),
      getScreenGeometry: () => getLinuxScreenGeometry(desktopContext),
      getActiveWindowBounds: () => getLinuxActiveWindowBounds(desktopContext),
      getWindowFrameExtents: (windowId) => getLinuxWindowFrameExtents(windowId, desktopContext),
      waitForPointerPress: (input) => waitForPointerPress({ ...input, ...(desktopContext.env === undefined ? {} : { env: desktopContext.env }) }),
      screenshot: (input) => captureLinuxScreenshot(input, desktopContext),
      captureWindowFast: (input) => captureLinuxWindowFast(input, desktopContext),
      listWindows: (input) => listLinuxWindows(input, desktopContext),
      invalidateWindowCache: () => clearWindowListCache(),
      setClipboard: (input) => setLinuxClipboard(input.text, desktopContext),
      getClipboard: () => getLinuxClipboard(desktopContext),
      // In a nested display nobody is competing for the cursor, so there is nothing to yield to.
      ...(config.execution?.yieldToUser === false || backgroundDisplay !== undefined || hiddenDesktop !== undefined ? {} : { userIdleMs: () => readUserIdleMs() }),
      browser: backgroundDisplay === undefined && hiddenDesktop === undefined
        ? getBrowserSession(config.osseoDir)
        : getBrowserSession(config.osseoDir, backgroundDisplay === undefined ? undefined : chromeBackgroundEnvironment(backgroundDisplay.env), hiddenDesktop === undefined ? undefined : ((desk) => (executable: string, args: string[]) => desk.launch(launchCommand(executable, args)))(hiddenDesktop), backgroundProfile(), backgroundDisplay === undefined ? undefined : chromeWindowArgs(backgroundDisplay.width, backgroundDisplay.height)),
      focusWindow: (input) => focusLinuxWindow(input, desktopContext),
      hotkey: (input) => sendLinuxHotkey(input, desktopContext),
      typeText: (input, options) => typeLinuxText(input, desktopContext, options),
      click: (input) => clickLinuxDesktop(input, desktopContext),
      pointer: (input) => performLinuxPointerAction(input, desktopContext),
      checkSandboxSupport: () => probeLinuxSandboxSupport({ env: process.env }),
      analyzeImage: (input) => analyzeLinuxImage(input, { env: process.env }),
      getAccessibilityTree: (input) => getLinuxAccessibilityTree(input, desktopContext),
      findAccessibilityElement: (input) => findLinuxAccessibilityElements(input, desktopContext),
      readTextAtPoint: (input) => readLinuxTextAtPoint(input, desktopContext),
      inspectAccessibilityElement: (input) =>
        inspectLinuxAccessibilityElement(input, desktopContext),
      invokeAccessibilityAction: (input) =>
        invokeLinuxAccessibilityAction(input, desktopContext),
      setAccessibilityValue: (input) => setLinuxAccessibilityValue(input, desktopContext),
      focusAccessibilityElement: (input) =>
        focusLinuxAccessibilityElement(input, desktopContext)
    };
    if (windowsHelper !== undefined) return windowsAutomation(baseLinux, windowsHelper, hiddenDesktop);
    return waylandPortal === undefined || backgroundDisplay !== undefined ? baseLinux : { ...baseLinux, ...createPortalDesktop(waylandPortal) };
  };
  const linux = makeLinux();
  const serverModulePath = fileURLToPath(import.meta.url);
  const runtime = {
    version: SERVER_VERSION,
    entryPath: path.join(path.dirname(serverModulePath), `index${path.extname(serverModulePath)}`),
    startedAt: new Date().toISOString()
  };
  // Nothing fixed sits over the work area. `frame: "always"` is four thin edge strips, so it does not count; a
  // `frame: true` frame is (today) shown around actions and does.
  const workCleanBase = dockLayout
    && (config.overlay?.dockReserveSpace ?? true)
    && !actionPill
    && (config.overlay?.frame ?? !dockLayout) !== true;
  const context: OsseoMcpContext = {
    sessionId,
    config,
    policy,
    registry,
    logger,
    failureLog,
    ...(trace === undefined ? {} : { trace }),
    overlay,
    actionOverlay,
    ...(actionTimeline === undefined ? {} : { actionTimeline }),
    notifySelfPause: (reason: string) => signalSelfPause(reason),
    overlayScreenshotSuppression: async (capture) => {
      try {
        return await overlay.withScreenshotSuppressed(capture);
      } finally {
        await actionOverlay.refresh();
      }
    },
    // The Windows overlay's marks are left out of screenshots by Windows, so a ring never makes a capture unclean there.
    workWindowCaptureClean: workCleanBase
      && !((config.overlay?.targetRing ?? !dockLayout) && backgroundDisplay === undefined && !windowsOverlay),
    // A configured ring is transient: a window capture needs the cards cleared only while one may be on screen.
    captureCleanNow: () => workCleanBase && !actionOverlay.ringActive(),
    captureFrameInset: config.overlay?.frame === "always" && windowsHelper === undefined ? OVERLAY_FRAME_THICKNESS : 0,
    linux,
    runtime
  };
  // Background placement: no action card or dock timeline (the viewer shows each agent); approvals still appear.
  for (const [key, value] of [["actionOverlay", actionOverlay], ["actionTimeline", actionTimeline]] as const) {
    if (value !== undefined) Object.defineProperty(context, key, { get: () => (cardsQuiet() ? undefined : value), enumerable: true, configurable: true });
  }
  // This session's placement. It starts from config.json and changes only through `status { placement }`
  // (setPlacement); other sessions and later edits of config.json do not move it. One switch at a time.
  let wantedPlacement: "background" | "foreground" = config.execution?.placement === "background" ? "background" : "foreground";
  let placementSwitch: Promise<string | undefined> | undefined;
  const currentPlacement = (): "background" | "foreground" => backgroundDisplay !== undefined || hiddenDesktop !== undefined ? "background" : "foreground";
  const syncPlacement = async (): Promise<string | undefined> => {
    if (options.linux !== undefined) return undefined;
    if (placementSwitch !== undefined) { await placementSwitch.catch(() => undefined); return undefined; }
    // The display ended under a running session (its window was closed, or Xephyr crashed): every call would fail on a
    // dead display. Close what is left of it and start a new one; the apps that were open there are gone.
    const lost = backgroundDisplay !== undefined && !backgroundDisplay.alive();
    if (!lost && wantedPlacement === currentPlacement()) return undefined;
    placementSwitch = (async () => {
      const wanted = wantedPlacement;
      if (lost) {
        const was = backgroundDisplay?.display;
        await context.linux.browser?.close().catch(() => undefined);
        await stopBackground().catch(() => undefined);
        try { await startBackground(); } catch (error) {
          wantedPlacement = "foreground";
          context.linux = makeLinux();
          return `The background display ${was ?? ""} ended and a new one could not start (${error instanceof Error ? error.message : String(error)}); this session is back on the person's screen.`.replace("  ", " ");
        }
        context.linux = makeLinux();
        return `The background display ${was ?? ""} ended (its window was closed or it crashed), so this session moved to a new one (${backgroundDisplay?.display ?? "background"}). Apps and pages that were open there are gone: open them again.`.replace("  ", " ");
      }
      await context.linux.browser?.close().catch(() => undefined);
      if (wanted === "background") {
        try {
          await startBackground();
        } catch (error) {
          wantedPlacement = "foreground";
          return `The background display could not start (${error instanceof Error ? error.message : String(error)}); this session stays on the person's screen.`;
        }
      } else {
        await stopLanes();
        await stopBackground();
      }
      context.linux = makeLinux();
      // Into background: the cards this session showed on the person's screen go away; the viewer takes over.
      if (wanted === "background") { await actionOverlay.dismiss().catch(() => undefined); await actionTimeline?.reset().catch(() => undefined); }
      const where = backgroundDisplay?.display ?? hiddenDesktop?.name;
      return wanted === "background"
        ? `This session now works in the background, on its own display (${where ?? "background"}) that the person watches in the Osseo agents window. Windows on the person's screen are out of reach from here: open the app or site again. If a site asks for a login, ask the person to press Take control on this agent's tile and log in; the login is kept for later background sessions.`
        : "This session now works on the person's screen. Its background display was closed.";
    })();
    try { return await placementSwitch; } finally { placementSwitch = undefined; }
  };
  context.setPlacement = async (placement) => {
    wantedPlacement = placement;
    return syncPlacement();
  };
  context.personScreenWindows = async () => {
    if (backgroundDisplay === undefined) return [];
    // No env: the person's own DISPLAY, as the server itself was started with.
    const listed = await listLinuxWindows({ includeTitles: true, limit: 100 }, { osseoDir: config.osseoDir });
    return listed.windows.map((window) => ({ windowId: window.windowId, ...(window.title === undefined ? {} : { title: window.title }), ...(window.appName === undefined ? {} : { appName: window.appName }) }));
  };
  context.placementInfo = () => {
    const display = backgroundDisplay?.display ?? hiddenDesktop?.name;
    return display === undefined ? { placement: currentPlacement() } : { placement: currentPlacement(), display };
  };

  // Lanes: more background displays for this session (see OsseoMcpContext.laneContext). Each lane is a full desktop
  // of its own (display, private bus, browser profile slot, views, execution queue) and a tile in the viewer.
  interface LaneSurface { display: string; hostWindowPid?: number; alive(): boolean; stop(): Promise<void> }
  interface Lane {
    n: number;
    id: string;
    /** A nested display (Linux) or a hidden desktop (Windows). */
    surface: LaneSurface;
    slot: number | undefined;
    context: OsseoMcpContext;
    since: string;
    title?: string;
    writes: Promise<void>;
  }
  const lanes = new Map<number, Lane>();
  const laneStarts = new Map<number, Promise<Lane>>();
  const laneProfile = (slot: number | undefined, display: string): string => slot !== undefined ? `background-${slot}` : `agent-background-${display.replace(/[^A-Za-z0-9-]/g, "")}`;
  const laneTile = (lane: Lane, activity?: TileDetails["activity"]): TileDetails => ({
    ...(activity === undefined ? {} : { activity }),
    ...(lane.surface.hostWindowPid === undefined ? {} : { hostWindowPid: lane.surface.hostWindowPid }),
    ...(lane.slot === undefined ? {} : { agent: lane.slot }),
    client: `${clientLabel ?? "Agent"} · lane ${lane.n}`,
    ...(lane.title === undefined ? {} : { windowTitle: lane.title }),
    since: lane.since
  });
  const writeLaneTile = (lane: Lane, activity?: TileDetails["activity"], readTitle = false): void => {
    lane.writes = lane.writes.then(async () => {
      if (lanes.get(lane.n) !== lane) return;
      if (readTitle) {
        const active = await Promise.race([lane.context.linux.getActiveWindow().catch(() => undefined), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 400))]);
        const title = active?.activeWindow?.title?.trim();
        if (title !== undefined && title !== "") lane.title = title.slice(0, 120);
      }
      await writeBackgroundRecord(config.osseoDir, lane.id, lane.surface.display, laneTile(lane, activity));
    }).catch(() => undefined);
  };
  const stopLane = async (lane: Lane): Promise<void> => {
    lanes.delete(lane.n);
    await closeBrowserSession(config.osseoDir, laneProfile(lane.slot, lane.surface.display)).catch(() => undefined);
    closePythonWorkersFor(lane.surface.display);
    await lane.surface.stop().catch(() => undefined);
    await lane.writes;
    await writeBackgroundRecord(config.osseoDir, lane.id, undefined).catch(() => undefined);
    if (lane.slot !== undefined) { try { releaseProfileSlot(config.osseoDir, lane.id, lane.slot); } catch { /* Freed when this process ends. */ } }
    await removeSessionRunState(config.osseoDir, lane.id).catch(() => undefined);
  };
  const stopLanes = async (): Promise<void> => {
    await Promise.all([...laneStarts.values()].map((start) => start.catch(() => undefined)));
    await Promise.all([...lanes.values()].map((lane) => stopLane(lane)));
  };
  const startLane = async (n: number): Promise<Lane> => {
    const id = laneSessionId(sessionId, n);
    const slot = claimProfileSlot(config.osseoDir, id);
    const release = (): void => { if (slot !== undefined) { try { releaseProfileSlot(config.osseoDir, id, slot); } catch { /* Freed when this process ends. */ } } };
    let surface: LaneSurface;
    let placement: PlacementState;
    if (process.platform === "win32") {
      // Windows: one more hidden desktop, driven through the same helper as the session's own.
      let hidden: HiddenDesktop;
      try { hidden = createHiddenDesktop(); } catch (error) {
        release();
        throw new Error(`background_display_unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
      let open = true;
      surface = { display: hidden.name, alive: () => open, stop: async () => { open = false; hidden.close(); } };
      placement = { backgroundDisplay: undefined, hiddenDesktop: hidden, desktopContext: { osseoDir: config.osseoDir }, profile: () => laneProfile(slot, hidden.name) };
    } else {
      const started = await startBackgroundDisplay({ hidden: executionNow.backgroundWindow !== "visible", reserveWidthFraction: backgroundDockShare() });
      if (!started.ok) { release(); throw new Error(`background_display_unavailable: ${started.reason}`); }
      surface = { display: started.display, ...(started.hostWindowPid === undefined ? {} : { hostWindowPid: started.hostWindowPid }), alive: () => started.alive(), stop: () => started.stop() };
      placement = { backgroundDisplay: started, hiddenDesktop: undefined, desktopContext: { osseoDir: config.osseoDir, env: started.env }, profile: () => laneProfile(slot, started.display) };
    }
    const linuxForLane = makeLinuxFor(placement);
    // A full copy of the session's context (own properties, getters kept), with the lane's id and desktop. Calls in
    // the lane queue behind each other, not behind the session's other lanes (the queue is keyed by this object).
    const derived = Object.defineProperties({}, Object.getOwnPropertyDescriptors(context)) as OsseoMcpContext;
    derived.sessionId = id;
    derived.linux = linuxForLane;
    derived.placementInfo = () => ({ placement: "background", display: surface.display });
    delete derived.laneContext;
    const lane: Lane = { n, id, surface, slot, context: derived, since: new Date().toISOString(), writes: Promise.resolve() };
    lanes.set(n, lane);
    await pruneDeadBackgroundRecords(config.osseoDir, { sessionId: id, display: surface.display }).catch(() => undefined);
    writeLaneTile(lane);
    if (executionNow.backgroundViewer !== false) openAgentsViewer();
    return lane;
  };
  context.laneContext = async (n: number): Promise<OsseoMcpContext> => {
    if (n === 1) return context;
    if (!Number.isInteger(n) || n < 2 || n > MAX_LANES) throw new Error(`lane_invalid: lanes are numbered 1 to ${MAX_LANES}.`);
    if (options.linux !== undefined || (process.platform !== "linux" && process.platform !== "win32")) throw new Error("lanes_unsupported: lanes run on Linux and Windows only; use lane 1.");
    if (currentPlacement() !== "background") throw new Error("lanes_need_background: lanes are extra background displays. Call status { placement: \"background\" } first (only when the person asked for background work), or leave lane out.");
    const existing = lanes.get(n);
    if (existing !== undefined) {
      if (existing.surface.alive()) return existing.context;
      await stopLane(existing);
    }
    let starting = laneStarts.get(n);
    if (starting === undefined) {
      starting = startLane(n);
      laneStarts.set(n, starting);
      void starting.finally(() => laneStarts.delete(n)).catch(() => undefined);
    }
    return (await starting).context;
  };
  context.laneInfo = () => [...lanes.values()].map((lane) => ({ lane: lane.n, display: lane.surface.display, ...(lane.title === undefined ? {} : { window: lane.title }) })).sort((a, b) => a.lane - b.lane);

  // The control panel lists running sessions from this record and can ask one to move (placement.request): the request
  // is taken here every 2 s and applied at once when no call is running, else before the next call.
  const sessionStartedAt = new Date().toISOString();
  let lastTool: string | undefined;
  let lastToolAt: string | undefined;
  let sessionRecordWrites: Promise<void> = Promise.resolve();
  let sessionRecordAt = 0;
  let callsInFlight = 0;
  let panelPlacementNote: string | undefined;
  /** What the switch said when it ran between calls; told to the agent with its next result. */
  let pendingSwitchNote: string | undefined;
  let sessionClosed = false;
  const saveSessionRecord = (force = false): void => {
    if (sessionClosed || (!force && Date.now() - sessionRecordAt < 3_000)) return;
    sessionRecordAt = Date.now();
    const where = context.placementInfo?.();
    const laneList = context.laneInfo?.().map((lane) => ({ lane: lane.lane, display: lane.display })) ?? [];
    sessionRecordWrites = sessionRecordWrites.then(() => sessionClosed ? undefined : writeSessionRecord(config.osseoDir, {
      sessionId,
      pid: process.pid,
      ...(clientLabel === undefined ? {} : { client: clientLabel }),
      placement: where?.placement ?? "foreground",
      ...(where?.display === undefined ? {} : { display: where.display }),
      ...(laneList.length === 0 ? {} : { lanes: laneList }),
      startedAt: sessionStartedAt,
      updatedAt: new Date().toISOString(),
      ...(lastTool === undefined || lastToolAt === undefined ? {} : { lastTool, lastAt: lastToolAt })
    })).catch(() => undefined);
  };
  const takePanelRequest = async (): Promise<void> => {
    if (options.linux !== undefined) return;
    const asked = await takeSessionPlacementRequest(config.osseoDir, sessionId).catch(() => undefined);
    if (asked === undefined) return;
    wantedPlacement = asked;
    panelPlacementNote = asked === "background"
      ? "The person moved this session to the background from the Osseo control panel."
      : "The person moved this session to their screen from the Osseo control panel.";
    if (callsInFlight === 0) {
      const note = await syncPlacement().catch(() => undefined);
      if (note !== undefined) pendingSwitchNote = note;
      saveSessionRecord(true);
    }
  };
  const panelPoll = options.linux === undefined && process.env.NODE_ENV !== "test" ? setInterval(() => { void takePanelRequest(); }, 2_000) : undefined;
  (panelPoll as unknown as { unref?: () => void } | undefined)?.unref?.();
  saveSessionRecord(true);
  const tools = [
    ...createSystemTools(),
    ...createVisionTools(),
    ...createShellTools(),
    ...createFileTools(),
    ...createDesktopTools(),
    ...createScreenTools(),
    ...createGuideTools(),
    createSeeTool(),
    ...createNumberedTools(),
    ...createAppTools(),
    ...createComputerTools(),
    ...createTaskTools(),
    ...createAgentTools(),
    ...createWindowTools(),
    ...createUiTools(),
    ...createClipboardTools(),
    ...createBrowserTools(),
    ...createOwnBrowserTools(),
    ...createWorkflowTools(),
    ...createMemoryTools()
  ];

  const loadedTools = materializeToolDefinitions(applyProductionExecutionMetadata(tools));
  registry.syncTools(toolCapabilities(loadedTools));
  context.tools = new Map(loadedTools.map((tool) => [tool.name, tool]));

  const toolProfile = config.tools?.profile ?? "desktop";
  const server = new Server(
    {
      name: "osseo",
      version: SERVER_VERSION
    },
    {
      capabilities: {
        tools: {},
        resources: {}
      },
      instructions: toolProfile === "desktop" ? DESKTOP_INSTRUCTIONS : SERVER_INSTRUCTIONS
    }
  );

  server.oninitialized = () => {
    clientLabel = friendlyClientName(server.getClientVersion()?.name);
    saveSessionRecord(true);
    // A session that started in background wrote its tile before the handshake: name it now.
    const display = backgroundDisplay?.display ?? hiddenDesktop?.name;
    if (display !== undefined) tileWrites = tileWrites.then(() => writeBackgroundRecord(config.osseoDir, sessionId, display, tileDetails())).catch(() => undefined);
  };

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: listResourceEntries()
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    try {
      const { mimeType, text } = await readResource(
        { registry: context.registry, config: context.config },
        request.params.uri
      );
      return { contents: [{ uri: request.params.uri, mimeType, text }] };
    } catch {
      throw new Error(`Unknown resource: ${request.params.uri}`);
    }
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listedTools(loadedTools, toolProfile).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: withLane(tool.name, tool.mcpInputSchema)
    }))
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = loadedTools.find((candidate) => candidate.name === request.params.name);

    if (tool === undefined) {
      const requestedName = request.params.name.slice(0, 200);
      const error = {
        code: "unknown_tool",
        message: `Unknown tool: ${summarizeForLog(requestedName)}`
      };
      const result: ToolResult = {
        ok: false,
        tool: requestedName,
        riskLevel: "observe",
        approval: {
          required: false,
          status: "not_required"
        },
        data: null,
        observations: ["The requested tool is not registered."],
        error
      };

      await logger.log({
        timestamp: new Date().toISOString(),
        sessionId: context.sessionId,
        tool: requestedName,
        riskLevel: "observe",
        ...(context.runtime === undefined ? {} : { serverVersion: context.runtime.version, serverPath: context.runtime.entryPath }),
        inputSummary: "Unknown tool call",
        approvalStatus: "not_required",
        ok: false,
        durationMs: 0,
        outputSummary: error.message,
        errorCode: error.code
      });

      return toMcpToolResult(result, config.output?.verbosity ?? "lean", resultState);
    }

    const requested = (request.params.arguments ?? {}) as Record<string, unknown>;
    // `lane` picks the display; the tool itself never sees it.
    const { lane: laneArgument, ...withoutLane } = requested;
    const rawInput: Record<string, unknown> = LANE_TOOLS.has(tool.name) ? withoutLane : requested;
    const laneNumber = LANE_TOOLS.has(tool.name) && laneArgument !== undefined && laneArgument !== 1 ? laneArgument : undefined;
    const quiet = cardsQuiet();
    const showActionCard = !quiet && shouldShowActionCard(tool.name, tool.execution?.executionClass, activityMode);
    const trackActivity = !quiet && shouldShowActivityCard(tool.name, activityMode);
    // Every call but the bookkeeping ones names what the agent does under its tile in the viewer.
    const tileLabel = quiet && !["status", "task.list", "task.get", "agent.status"].includes(tool.name) ? tileActionLabel(tool.name, rawInput, activitySummary(tool, rawInput)) : undefined;
    const tileDisplay = (): string | undefined => backgroundDisplay?.display ?? hiddenDesktop?.name;
    if (tileLabel !== undefined && laneNumber === undefined) writeTile(tileDisplay(), { label: tileLabel, outcome: "running", at: new Date().toISOString() });
    if (showActionCard) recordActivity(config.osseoDir, sessionId, activityMode, tool.name, "started", actionOverlay);
    if (trackActivity) void taskActivity?.noteActivity({ toolName: tool.name, summary: activitySummary(tool, rawInput) });
    if (typeof (rawInput as Record<string, unknown>).confirmationToken === "string") {
      attentionChime?.stop();
      if (hostAttention !== undefined) await hostAttention.resolveConfirmation();
    }
    callsInFlight += 1;
    try {
    await takePanelRequest();
    const switchNote = (await syncPlacement()) ?? pendingSwitchNote;
    pendingSwitchNote = undefined;
    const placementNote = panelPlacementNote !== undefined && switchNote !== undefined ? `${panelPlacementNote} ${switchNote}` : switchNote;
    if (switchNote !== undefined) panelPlacementNote = undefined;
    if (!["status", "agent.status", "task.list", "task.get"].includes(tool.name)) { lastTool = tool.name; lastToolAt = new Date().toISOString(); }
    let callContext = context;
    let laneFailure: ToolResult | undefined;
    if (laneNumber !== undefined) {
      try {
        if (typeof laneNumber !== "number") throw new Error("lane_invalid: lane is a number from 1 to 4.");
        callContext = await context.laneContext!(laneNumber);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = /^([a-z_]+):/.exec(message)?.[1] ?? "lane_unavailable";
        laneFailure = toolFailure({ tool: tool.name, riskLevel: "observe", error: { code, message: message.replace(/^[a-z_]+:\s*/, "") }, observations: [message.replace(/^[a-z_]+:\s*/, "")] });
      }
    }
    const lane = laneNumber === undefined || laneFailure !== undefined ? undefined : lanes.get(laneNumber as number);
    if (lane !== undefined && tileLabel !== undefined) writeLaneTile(lane, { label: tileLabel, outcome: "running", at: new Date().toISOString() });
    const result = laneFailure ?? await runTool(tool, rawInput, callContext);
    if (lane !== undefined) result.observations = [`Lane ${lane.n} (${lane.surface.display}).`, ...result.observations];
    if (placementNote !== undefined) result.observations = [placementNote, ...result.observations];
    // Hidden tools stay callable. Name the tool to use instead, once.
    if (toolProfile === "desktop" && !isDefaultTool(tool.name)) result.observations = [...result.observations, hiddenToolHint(tool.name)];
    if (result.error?.code === "confirmation_required") {
      signalApprovalRequired();
      void pushNotify("approval");
      void hostAttention?.requestConfirmation();
      const tokenId = result.confirmation?.tokenId;
      if (tokenId !== undefined) {
        attentionChime?.start(async () => (await listConfirmations(config.osseoDir)).some((record) => record.tokenId === tokenId && record.status === "pending"));
      }
      if (tokenId !== undefined && config.approvals?.chat !== false && server.getClientCapabilities()?.elicitation !== undefined) {
        const { outcome, policy } = await askInChatDetailed({
          osseoDir: config.osseoDir,
          sessionId: context.sessionId,
          tokenId,
          elicit: (params) => server.elicitInput(params as Parameters<typeof server.elicitInput>[0], { timeout: 120_000 }) as ReturnType<ElicitFn>
        });
        if (outcome !== undefined) attentionChime?.stop();
        if (outcome === "approved") {
          await hostAttention?.resolveConfirmation();
          result.observations.push(`The person approved this in chat. Repeat the same call with confirmationToken ${tokenId}.`);
          if (policy !== undefined) result.observations.push(policy.written ? `The person chose Always allow here: this kind of action now runs without a prompt (policy.toml rule ${policy.index}).` : policy.message);
        } else if (outcome === "denied") {
          result.observations.push("The person denied this action in chat. Do not retry it.");
        }
      }
    }
    else if (result.overlay?.startsWith("unavailable:") === true) signalOverlayUnavailable();
    if (showActionCard || (result.error?.code === "confirmation_required" && activityMode !== "off")) {
      recordActivity(config.osseoDir, sessionId, activityMode, tool.name, "finished", actionOverlay, activityOutcome(result));
    }
    if (trackActivity) {
      void taskActivity?.noteActivity({
        toolName: tool.name,
        summary: activitySummary(tool, rawInput),
        outcome: result.ok ? "done" : "failed"
      });
    }
    if (tileLabel !== undefined && (lane !== undefined || (laneNumber === undefined && tileDisplay() !== undefined))) {
      // Refused by a pause, stop or takeover: held, not failed (the card says so instead of showing an error).
      const held = ["pause_requested", "emergency_stop_requested", "human_takeover_active"].includes(result.error?.code ?? "");
      const outcome = result.error?.code === "confirmation_required" ? "waiting" : result.ok ? "done" : held ? "held" : "failed";
      if (lane !== undefined) writeLaneTile(lane, { label: tileLabel, outcome, at: new Date().toISOString() }, true);
      else writeTile(tileDisplay(), { label: tileLabel, outcome, at: new Date().toISOString() }, true);
    }
    if (!quiet) { try { await taskActivity?.observe(tool.name, result); } catch { /* Task card updates are advisory. */ } }
    saveSessionRecord(switchNote !== undefined || lane !== undefined);
    return toMcpToolResult(result, config.output?.verbosity ?? "lean", resultState);
    } finally {
      callsInFlight -= 1;
    }
  });

  let resourceClosePromise: Promise<void> | undefined;
  const closeResources = async (): Promise<void> => {
    if (resourceClosePromise !== undefined) return await resourceClosePromise;
    resourceClosePromise = (async () => {
      await taskActivity?.close();
      await handoffOverlay?.close();
      await approvalOverlay?.close();
      await context.linux.browser?.close().catch(() => undefined);
      await waylandPortal?.close().catch(() => undefined);
      sessionClosed = true;
      if (panelPoll !== undefined) clearInterval(panelPoll);
      await sessionRecordWrites;
      await stopLanes().catch(() => undefined);
      await stopBackground().catch(() => undefined);
      // This agent's own pause or stop ends with it.
      await removeSessionRunState(config.osseoDir, sessionId).catch(() => undefined);
      await actionOverlay.close();
      await actionTimeline?.close();
      await overlay.close();
      windowsHelper?.close();
      if (process.env.NODE_ENV !== "test") sweepOrphanedOverlayRenderers();
    })();
    return await resourceClosePromise;
  };
  server.onclose = () => { void closeResources(); };
  return {
    server,
    context,
    closeResources
  };
}

/** The shared tools with the desktop parts replaced by the Windows helper. */
function windowsAutomation(base: LinuxAutomation, helper: WindowsHelperProcess, hidden?: HiddenDesktop): LinuxAutomation {
  const desktop = createWindowsDesktop(hidden === undefined ? createWindowsTransport(helper) : hidden.transport(helper));
  if (hidden !== undefined) {
    return {
      ...base,
      ...desktop,
      // The person's browser would join its running copy on their own screen; the agent's browser runs hidden.
      openUrl: async (input) => ({ opened: false, url: input.url, launcher: "none", reason: "In background placement web pages open in the agent's own browser: use open with a url." }),
      openApp: async (input) => {
        // The file goes last on the command line, as on Linux (open { app, file } checked it is absolute and readable).
        const started = hidden.launch(launchCommand(input.appName, input.files ?? []));
        return started.ok
          ? { opened: true, appId: input.appName, pid: started.pid, strategy: "cli_or_script", reason: "Started on the background desktop." }
          : { opened: false, appId: input.appName, strategy: "cli_or_script", reason: started.reason };
      },
      analyzeImage: (input) => analyzeWindowsImage(helper, input)
    };
  }
  return {
    ...base,
    ...desktop,
    openUrl: (input) => openWindowsUrl(input),
    openApp: (input) => openAndRaise(desktop, input.appName, () => base.openApp(input)),
    analyzeImage: (input) => analyzeWindowsImage(helper, input)
  };
}

/** Windows OCR through the same parsing, redaction and cache as Tesseract on Linux. */
async function analyzeWindowsImage(helper: WindowsHelperProcess, input: Parameters<typeof analyzeLinuxImage>[0]): ReturnType<typeof analyzeLinuxImage> {
  const result = await analyzeLinuxImage(input, {
    tesseractPath: "windows-ocr",
    run: async (_command, args) => {
      try {
        const reply = await helper.request<OcrReply>("ocr", { path: args[0] }, 30_000);
        return { exitCode: 0, stdout: toTesseractTsv(reply), timedOut: false, truncated: false };
      } catch {
        return { exitCode: 1, stdout: "", timedOut: false, truncated: false };
      }
    }
  });
  if (result.backend !== "tesseract") return result;
  return { ...result, backend: "windows-ocr", reason: result.supported ? "Local Windows OCR completed." : result.reason };
}

// Upper bound on cleanup after the client is gone. Past it the process exits anyway, so a wedged
// overlay renderer cannot keep cards on screen after the session ended.
const STDIO_EXIT_DEADLINE_MS = 6_000;

export async function startStdioServer(): Promise<void> {
  const { server, closeResources } = await createOsseoMcpServer();
  const transport = new StdioServerTransport();
  const exitOnStdinEnd = process.env.OSSEO_STDIO_EXIT_ON_STDIN_END === "1";
  let stopping = false;

  // The MCP stdio contract ends a session by closing the client's stdin, so exit then. An idle
  // event loop is not enough: overlay renderers hold pipes to this process, so it would never
  // drain and the cards would outlive the session.
  const shutdown = (exitCode: number): void => {
    if (stopping) return;
    stopping = true;
    const exit = (): void => { process.exit(exitCode); };
    const deadline = setTimeout(exit, STDIO_EXIT_DEADLINE_MS);
    void (async () => {
      await transport.close().catch(() => undefined);
      await closeResources().catch(() => undefined);
    })().finally(() => {
      clearTimeout(deadline);
      exit();
    });
  };

  process.stdin.once("end", () => { shutdown(0); });
  process.stdin.once("close", () => { shutdown(0); });
  process.once("SIGHUP", () => { shutdown(129); });
  process.once("SIGINT", () => { shutdown(130); });
  process.once("SIGTERM", () => { shutdown(143); });

  await server.connect(transport);
  process.stdin.resume();

  if (exitOnStdinEnd) {
    setTimeout(() => { shutdown(0); }, 1_000);
  }
}