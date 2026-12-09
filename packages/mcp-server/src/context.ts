import type {
  OsseoConfig,
  AppDetectionResult,
  AppOpenResult,
  AppStrategyResult,
  AppStrategyTaskType,
  AuditLogger,
  FailureRecorder,
  ToolTraceLogger,
  AccessibilityFindElementResult,
  AccessibilityFieldAtPointResult,
  AccessibilityFocusElementResult,
  AccessibilityInspectElementResult,
  AccessibilityInvokeActionResult,
  AccessibilitySetValueResult,
  AccessibilityTreeResult,
  CapabilityRegistrySnapshot,
  DesktopCapabilitiesResult,
  DesktopClickResult,
  DesktopPointerResult,
  DesktopGetActiveWindowResult,
  DesktopHotkeyResult,
  DesktopScreenshotResult,
  DesktopTypeTextResult,
  DesktopWindowContext,
  WindowFocusResult,
  WindowListResult,
  DependencyCheckResult,
  DependencyKind,
  FileEnsureDirResult,
  FileExistsResult,
  FileListResult,
  FileReadResult,
  FileWriteResult,
  InstalledAppSummary,
  RuntimePolicy,
  ShellRunResult,
  SystemInfo,
  SandboxSupportProbeResult
  ,VisionGroundingResult, VisionMode
} from "@osseo/core";
import type { OverlayManager } from "@osseo/app-overlay";
import type { BrowserAutomation, LinuxClipboardResult, RunSafeCommandInput, UrlOpenBrowser, UrlOpenResult } from "@osseo/os-linux";
import type { AnyOsseoToolDefinition } from "./tool-runner.js";
import type { ToolActionOverlay } from "./action-overlay.js";
import type { ActionTimeline } from "./action-timeline.js";

export interface LinuxAutomation {
  getSystemInfo(): Promise<SystemInfo> | SystemInfo;
  checkDependency(input: { name: string; kind?: DependencyKind }): Promise<DependencyCheckResult>;
  detectApp(input: { appName: string }): Promise<AppDetectionResult>;
  listInstalledApps(input: { query?: string; limit?: number }): Promise<{ apps: InstalledAppSummary[]; truncated: boolean }>;
  openApp(input: { appName: string; files?: string[] }): Promise<AppOpenResult>;
  openUrl?(input: { url: string; browser?: UrlOpenBrowser }): Promise<UrlOpenResult>;
  getAppStrategy(input: { appName: string; taskType?: AppStrategyTaskType }): Promise<AppStrategyResult>;
  runSafeCommand(input: RunSafeCommandInput): Promise<ShellRunResult>;
  writeFile(input: {
    path: string;
    content: string;
    encoding?: "utf8" | "base64";
    createParents?: boolean;
  }): Promise<FileWriteResult>;
  readFile(input: { path: string; encoding?: "utf8" | "base64"; maxBytes?: number }): Promise<FileReadResult>;
  fileExists(input: { path: string }): Promise<FileExistsResult>;
  listDirectory(input: { path: string; limit?: number }): Promise<FileListResult>;
  ensureDir(input: { path: string }): Promise<FileEnsureDirResult>;
  copyFile?(input: { source: string; destination: string }): Promise<{ source: string; destination: string; copied: boolean }>;
  moveFile?(input: { source: string; destination: string }): Promise<{ source: string; destination: string; moved: boolean }>;
  deletePath?(input: { path: string; recursive?: boolean }): Promise<{ path: string; deleted: boolean }>;
  getDesktopCapabilities(): Promise<DesktopCapabilitiesResult>;
  getActiveWindow(): Promise<DesktopGetActiveWindowResult>;
  /** Fast active-window capture for effect checks. False: not possible here, use screenshot. */
  captureWindowFast?(input: { path: string }): Promise<boolean>;
  screenshot(input: {
    path: string;
    includeActiveWindowOnly?: boolean;
    format?: "png" | "jpeg";
    quality?: number;
    scale?: number;
    region?: { x: number; y: number; width: number; height: number };
    trim?: { left: number; top: number; right: number; bottom: number };
  }): Promise<DesktopScreenshotResult>;
  listWindows(input: { limit?: number; includeTitles?: boolean }): Promise<WindowListResult>;
  /** Drops the short-lived window-list cache so the next listing reflects a just-performed action. */
  invalidateWindowCache?(): void;
  setClipboard?(input: { text: string }): Promise<LinuxClipboardResult>;
  getClipboard?(): Promise<LinuxClipboardResult>;
  /** Milliseconds since the last keyboard/pointer input, or undefined when unknown. */
  userIdleMs?(): Promise<number | undefined>;
  /** Dedicated-Chrome automation over the DevTools Protocol; absent when no browser is installed. */
  /** The keys that put the cursor where an open file dialog takes a path. Default ctrl+L (GTK). */
  fileDialogLocationKeys?: string[];
  /** Makes the small JPEG sent back to the agent. Set where ffmpeg is not available (Windows); otherwise ffmpeg is used. */
  downscaleToJpeg?(inputPath: string, outputPath: string, maxWidth: number): Promise<boolean>;
  browser?: BrowserAutomation;
  /** Nested X display all desktop work runs on, when execution.placement is background. */
  backgroundDisplay?: string;
  /** The background display has its own accessibility bus, so ui.* and see's accessibility list reach only its apps. */
  backgroundAccessibility?: boolean;
  /** Where the background display's window sits on the person's screen (guide marks are drawn there). */
  backgroundOrigin?: () => Promise<{ x: number; y: number } | undefined>;
  /** Linux background: bring the display's own (normally hidden) window in front of the person, or hide it again. */
  backgroundReveal?: () => Promise<boolean>;
  backgroundConceal?: () => Promise<boolean>;
  /**
   * Windows background placement: the hidden desktop is never on the person's screen, so guide marks are handed
   * to the viewer, which draws them over its picture of that desktop. undefined removes them.
   */
  /** A real click the person made on the viewer's picture after `since` (ms), in hidden-desktop pixels, or undefined. */
  backgroundGuidePress?: (since: number) => Promise<{ x: number; y: number } | undefined>;
  backgroundGuide?: (guide: { windowId: string; marks: Array<{ bounds: { x: number; y: number; width: number; height: number }; text: string }>; expiresAt: string } | undefined) => Promise<{ viewerOpen: boolean }>;
  /** Set when this OS has no desktop adapter; desktop-touching tools then fail with unsupported_platform. */
  unsupportedPlatform?: string;
  focusWindow(input: { windowId?: string; appName?: string; title?: string; pid?: number }): Promise<WindowFocusResult>;
  hotkey(input: { keys: string[]; repeat?: number; activeWindow: DesktopWindowContext }): Promise<DesktopHotkeyResult>;
  typeText(input: { text: string; activeWindow: DesktopWindowContext }, options?: { settle?: () => Promise<unknown> }): Promise<DesktopTypeTextResult>;
  click(input: {
    x: number;
    y: number;
    button?: "left" | "middle" | "right";
    activeWindow: DesktopWindowContext;
  }): Promise<DesktopClickResult>;
  pointer?(input: { action: "move_mouse" | "scroll" | "double_click" | "right_click" | "drag"; activeWindow: DesktopWindowContext; x?: number; y?: number; direction?: "up" | "down" | "left" | "right"; amount?: number; startX?: number; startY?: number; endX?: number; endY?: number; durationMs?: number }): Promise<DesktopPointerResult>;
  checkSandboxSupport?(): Promise<SandboxSupportProbeResult>;
  analyzeImage?(input: { imagePath: string; source: "osseo_screenshot" | "osseo_output"; basename: string; mode: VisionMode; maxItems: number }): Promise<VisionGroundingResult>;
  getScreenGeometry?(): Promise<{ supported: boolean; bounds?: { x: number; y: number; width: number; height: number }; reason: string }>;
  /** Resolves on the person's next left-button press inside one of the regions. Read-only; absent on Windows. */
  waitForPointerPress?(input: { regions: Array<{ x: number; y: number; width: number; height: number }>; timeoutMs: number; signal?: AbortSignal }): Promise<{ pressed: true; index: number; x: number; y: number } | { pressed: false; reason: "timeout" | "aborted" | "unavailable"; detail?: string }>;
  getActiveWindowBounds?(): Promise<{ supported: boolean; bounds?: { x: number; y: number; width: number; height: number }; reason: string }>;
  /** Shadow margins of a client-side decorated window (_GTK_FRAME_EXTENTS); undefined when unknown. */
  getWindowFrameExtents?(windowId: string): Promise<{ left: number; right: number; top: number; bottom: number } | undefined>;
  getAccessibilityTree(input: {
    appName?: string;
    windowId?: string;
    pid?: number;
    maxDepth?: number;
    maxNodes?: number;
    includeText?: boolean;
  }): Promise<AccessibilityTreeResult>;
  findAccessibilityElement(input: {
    appName?: string;
    windowId?: string;
    pid?: number;
    query: string;
    role?: string;
    limit?: number;
  }): Promise<AccessibilityFindElementResult>;
  /** The editable text field at a screen point, for desktop.set_field's checks. Optional for fakes. */
  readTextAtPoint?(input: { appName?: string; pid?: number; x: number; y: number }): Promise<AccessibilityFieldAtPointResult>;
  inspectAccessibilityElement(input: {
    appName?: string;
    windowId?: string;
    pid?: number;
    elementId?: string;
    query?: string;
    role?: string;
  }): Promise<AccessibilityInspectElementResult>;
  invokeAccessibilityAction(input: {
    appName?: string;
    windowId?: string;
    pid?: number;
    elementId?: string;
    query?: string;
    role?: string;
    actionName: string;
    requireExactMatch?: boolean;
  }): Promise<AccessibilityInvokeActionResult>;
  setAccessibilityValue(input: {
    appName?: string;
    windowId?: string;
    pid?: number;
    elementId?: string;
    query?: string;
    role?: string;
    value: string;
    dataSensitivity?: "none" | "low" | "sensitive" | "secret";
  }): Promise<AccessibilitySetValueResult>;
  focusAccessibilityElement(input: {
    appName?: string;
    windowId?: string;
    pid?: number;
    elementId?: string;
    query?: string;
    role?: string;
  }): Promise<AccessibilityFocusElementResult>;
}

export interface OsseoRuntimeInfo {
  version: string;
  entryPath: string;
  startedAt: string;
}

export interface OsseoMcpContext {
  /** This session's placement: switch it (the result is a note for the agent) and report it with the display. */
  setPlacement?: (placement: "background" | "foreground") => Promise<string | undefined>;
  placementInfo?: () => { placement: "background" | "foreground"; display?: string };
  /**
   * Lanes: more background displays for this session, so one agent drives several apps at the same time. Lane 1 is
   * the session's own placement; lanes 2..4 start on first use (background only, Linux). Each lane has its own
   * display, browser profile, views and execution queue, so calls to different lanes run in parallel.
   */
  laneContext?: (lane: number) => Promise<OsseoMcpContext>;
  /** The lanes running now, with their displays (status reports them). */
  laneInfo?: () => Array<{ lane: number; display: string; window?: string }>;
  /** Background placement on Linux: the windows on the person's own screen (out of reach; listed so the agent can say so). */
  personScreenWindows?: () => Promise<Array<{ windowId: string; title?: string; appName?: string }>>;
  sessionId: string;
  runtime?: OsseoRuntimeInfo;
  config: OsseoConfig;
  policy: RuntimePolicy;
  /** True only while the runner executes an exact confirmed effect. */
  confirmationSatisfied?: boolean;
  /** Called when a guard pauses the agent, with the exact command that resumes it. */
  notifySelfPause?: (reason: string) => void;
  registry: CapabilityRegistrySnapshot;
  logger: AuditLogger;
  /** Development failure log (`logs/failures.jsonl`); optional so tests can omit it. */
  failureLog?: FailureRecorder;
  /** Optional timestamped phase trace, enabled with OSSEO_TRACE=1. */
  trace?: ToolTraceLogger;
  /** Internal to a confirmed computer.run_steps execution; never set by MCP input. */
  planApproval?: { planFingerprint: string; maxRisk: "low" | "medium" };
  /** One-based step position within the current computer.run_steps plan. */
  planStep?: { index: number; total: number; /** The step states an expectation, so it keeps its own pixel check. */ checked?: boolean };
  /** Set while a plan is being previewed: nested calls resolve effects but never mint tokens. */
  previewOnly?: boolean;
  overlay?: OverlayManager;
  actionOverlay?: ToolActionOverlay;
  actionTimeline?: ActionTimeline;
  /** Captures a screenshot with all visual surfaces temporarily removed. */
  overlayScreenshotSuppression?: <T>(capture: () => Promise<T>) => Promise<T>;
  /**
   * True when no Osseo window can overlap the work area (dock layout with reserved space, no floating
   * pill, frame or ring). Window-only captures then need no hide-and-restore, so cards never blink.
   */
  workWindowCaptureClean?: boolean;
  /**
   * Like `workWindowCaptureClean`, asked at capture time: true while nothing transient (a target ring) is over the
   * work area. The always-on edge frame is four thin strips and does not count.
   */
  captureCleanNow?: () => boolean;
  /** Pixels of always-on edge frame strips along the screen edges (0 when there is none). */
  captureFrameInset?: number;
  /** Live tool definitions for governed nested execution (plan executor). */
  tools?: Map<string, AnyOsseoToolDefinition<any>>;
  linux: LinuxAutomation;
}

/** The plain per-call context the safety classifier needs. */
export function safetyContext(context: OsseoMcpContext): {
  ownerSessionId: string;
  osseoDir: string;
  protectedPaths: string[];
  confirmationSatisfied?: boolean;
} {
  return {
    ownerSessionId: context.sessionId,
    osseoDir: context.config.osseoDir,
    protectedPaths: [context.config.configPath, context.config.logFile],
    ...(context.confirmationSatisfied === true ? { confirmationSatisfied: true } : {})
  };
}
