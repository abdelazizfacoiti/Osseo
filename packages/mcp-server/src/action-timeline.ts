import type { OverlayManager } from "@osseo/app-overlay";
import { OVERLAY_TIMELINE_MAX_ENTRIES, type OverlayTimelineEntry, type OverlayTimelineState, type OverlayWidget, type OverlayWidgetComponent, type ToolResult } from "@osseo/core";

/*
 * The dock timeline: a running, newest-first list of what the agent did, so a
 * human glancing at the screen can follow the sequence of actions. Labels are
 * built from a small allowlist of input fields (coordinates, key names, app
 * names, counts) - never typed text, file contents, or full commands.
 */

export interface TimelineAlertState {
  stopped: boolean;
  paused: boolean;
  /** Present while an agent client or Osseo waits for the user. */
  attention?: { source: string; reason: string };
}

export interface ActionTimelineOptions {
  sessionId: string;
  maxEntries?: number;
  alertPollMs?: number;
  /** Hide the dock (and release its reserved space) this long after the last action; 0 keeps it. */
  idleHideMs?: number;
  /** After the user closes the timeline, a new burst of activity this long after the last one reopens it. */
  reopenAfterMs?: number;
  now?: () => number;
  /** Clock label for entries; injectable so tests do not depend on the local timezone. */
  clock?: (epochMs: number) => string;
  readAlerts?: () => Promise<TimelineAlertState>;
  /** True while the session works in the background: the panel shows nothing then. */
  quiet?: () => boolean;
}

interface Entry {
  id: number;
  label: string;
  /** Observation-only tools collapse into one "Looked at screen" group. */
  observe: boolean;
  detail?: string;
  state: OverlayTimelineState;
  startedAt: number;
  finishedAt?: number;
}

const OBSERVE_TOOLS = new Set(["desktop.screenshot", "window.list", "ui.tree", "ui.find", "vision.find_text_on_screen", "computer.observe_state"]);
const HALT_CODES = new Set(["emergency_stop_requested", "human_takeover_active", "pause_requested"]);

function record(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

function text(value: unknown, limit = 60): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim().slice(0, limit) : undefined;
}

function basename(value: unknown): string | undefined {
  const raw = text(value, 400);
  return raw === undefined ? undefined : raw.split("/").filter(Boolean).pop()?.slice(0, 60);
}

function point(input: Record<string, unknown>): string {
  return typeof input.x === "number" && typeof input.y === "number" ? ` (${input.x},${input.y})` : "";
}

function hostOf(url: unknown): string | undefined {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "file:" ? "local file" : parsed.hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function targetApp(input: Record<string, unknown>): string | undefined {
  const target = record(input.target);
  const active = record(input.activeWindow);
  return text(target.appName, 40) ?? text(active.appName, 40) ?? text(input.appName, 40);
}

/** Short human label for one tool call, built only from non-sensitive fields. */
export function describeAction(tool: string, rawInput: unknown): string {
  const input = record(rawInput);
  const app = targetApp(input);
  const where = app === undefined ? "" : ` · ${app}`;
  switch (tool) {
    case "desktop.click": return `Click${point(input)}${where}`;
    case "desktop.type_text": return `Type ${typeof input.text === "string" ? input.text.length : 0} chars${where}`;
    case "desktop.hotkey": return Array.isArray(input.sequence) ? `Keys ${input.sequence.length} in order${where}` : `Keys ${Array.isArray(input.keys) ? input.keys.map((key) => String(key).slice(0, 20)).join("+").slice(0, 40) : ""}${where}`;
    case "desktop.screenshot": return input.includeActiveWindowOnly === true ? "Screenshot (window)" : "Screenshot";
    case "desktop.pointer": {
      const action = text(input.action, 20) ?? (input.startX !== undefined ? "drag" : input.direction !== undefined ? "scroll" : "move_mouse");
      if (action === "scroll") return `Scroll ${text(input.direction, 10) ?? ""} ×${typeof input.amount === "number" ? input.amount : 3}${point(input)}${where}`;
      return `${action.replace("_", " ").replace(/^./, (first) => first.toUpperCase())}${point(input)}${where}`;
    }
    case "window.focus": return `Focus ${text(record(input.target).appName, 40) ?? text(input.appName, 40) ?? "window"}`;
    case "window.list": return "List windows";
    case "app.open": return `Open ${text(input.appName, 40) ?? "app"}`;
    case "app.open_url": return `Open ${hostOf(input.url) ?? "URL"}${input.browser === undefined ? "" : ` in ${String(input.browser).slice(0, 20)}`}`;
    case "shell.run": return `Run ${basename(input.command)?.split(/\s+/)[0] ?? "command"}`;
    case "file.write": return `Write ${basename(input.path) ?? "file"}`;
    case "file.read": return `Read ${basename(input.path) ?? "file"}`;
    case "file.copy": case "file.move": return `${tool === "file.copy" ? "Copy" : "Move"} ${basename(input.source) ?? "file"}`;
    case "file.delete": return `Delete ${basename(input.path) ?? "file"}`;
    case "computer.wait": return `Wait ${typeof input.ms === "number" ? `${(input.ms / 1000).toFixed(1)}s` : ""}`;
    case "computer.wait_for": return input.titleMatches !== undefined ? "Wait for a window" : input.text !== undefined ? "Wait for text" : "Wait for the screen";
    case "computer.run_steps": return `Plan · ${Array.isArray(input.steps) ? input.steps.length : 0} steps`;
    case "vision.find_text_on_screen": return "Read screen text";
    case "browser.open": return `Open browser${hostOf(input.url) === undefined ? "" : ` · ${hostOf(input.url)}`}`;
    case "browser.snapshot": return "Read page";
    case "browser.click": return "Click page element";
    case "browser.type": return `Type ${typeof input.text === "string" ? input.text.length : 0} chars into page`;
    case "browser.navigate": return `Browser ${text(input.action, 10) ?? "navigate"}${hostOf(input.url) === undefined ? "" : ` · ${hostOf(input.url)}`}`;
    case "browser.close": return "Close browser";
    case "ui.tree": return `Read UI${app === undefined ? "" : ` of ${app}`}`;
    case "ui.find": return `Find "${text(input.query, 30) ?? ""}"${where}`;
    case "ui.activate": return `Press ${text(input.query, 30) === undefined ? "control" : `"${text(input.query, 30)}"`}${where}`;
    case "ui.set_text": return `Fill ${typeof input.value === "string" ? input.value.length : 0} chars${where}`;
    // The numbered tools, named in words (their nested desktop call usually shows instead).
    case "see": return "Look at the screen";
    case "screen.read": return "Read the screen";
    case "open": return input.url !== undefined ? `Open ${hostOf(input.url) ?? "a page"}` : `Open ${text(input.app, 40) ?? "app"}`;
    case "windows": return input.focus !== undefined ? "Switch window" : "List windows";
    case "wait": return input.window !== undefined ? "Wait for a window" : input.text !== undefined ? "Wait for text" : "Wait";
    case "click": return typeof input.n === "number" ? `Click #${input.n}` : `Click${point(input)}`;
    case "type": return `Type ${typeof input.text === "string" ? input.text.length : 0} chars`;
    case "key": return "Press keys";
    case "scroll": return `Scroll ${text(input.direction, 10) ?? ""}`.trim();
    case "drag": return "Drag";
    case "ask": return "Ask the person";
    case "steps": return `Plan · ${Array.isArray(input.steps) ? input.steps.length : 0} steps`;
    default: return tool.slice(0, 60);
  }
}

function outcomeState(result: ToolResult): OverlayTimelineState {
  if (result.ok) return "done";
  const code = result.error?.code ?? "";
  if (code === "confirmation_required" || code === "approval_required") return "waiting";
  if (HALT_CODES.has(code)) return "halted";
  return "failed";
}

function defaultClock(epochMs: number): string {
  return new Date(epochMs).toTimeString().slice(0, 8);
}

export class ActionTimeline {
  #recorded = 0;
  readonly #manager: OverlayManager;
  readonly #widgetId: string;
  readonly #max: number;
  readonly #now: () => number;
  readonly #clock: (epochMs: number) => string;
  readonly #readAlerts: (() => Promise<TimelineAlertState>) | undefined;
  readonly #quiet: () => boolean;
  readonly #entries: Entry[] = [];
  #sequence = 0;
  #started = false;
  #disposed = false;
  #alerts: TimelineAlertState = { stopped: false, paused: false };
  #renderQueue: Promise<void> = Promise.resolve();
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #alertTimer: ReturnType<typeof setInterval> | undefined;
  readonly #idleHideMs: number;
  readonly #reopenAfterMs: number;
  #dismissedByUser = false;
  #lastActivityAt = 0;

  constructor(manager: OverlayManager, options: ActionTimelineOptions) {
    this.#manager = manager;
    this.#widgetId = `osseo-timeline-${options.sessionId}`.slice(0, 120);
    this.#max = Math.max(1, Math.min(OVERLAY_TIMELINE_MAX_ENTRIES, options.maxEntries ?? OVERLAY_TIMELINE_MAX_ENTRIES));
    this.#now = options.now ?? Date.now;
    this.#clock = options.clock ?? defaultClock;
    this.#readAlerts = options.readAlerts;
    this.#quiet = options.quiet ?? (() => false);
    this.#idleHideMs = options.idleHideMs ?? 0;
    this.#reopenAfterMs = options.reopenAfterMs ?? 60_000;
    this.#alertTimer = setInterval(() => { void this.#tick(); }, options.alertPollMs ?? 1_000);
    const timer = this.#alertTimer as unknown as { unref?: () => void };
    timer.unref?.();
  }

  /** True while the timeline card is on screen. */
  get visible(): boolean { return this.#started; }

  get widgetId(): string { return this.#widgetId; }

  /** How many calls have been recorded since start; a wrapper uses it to see whether its nested call showed up. */
  get recorded(): number { return this.#recorded; }

  begin(tool: string, input: unknown): (result: ToolResult) => Promise<void> {
    this.#recorded += 1;
    const entry: Entry = { id: ++this.#sequence, label: describeAction(tool, input), observe: OBSERVE_TOOLS.has(tool), state: "running", startedAt: this.#now() };
    if (this.#dismissedByUser && entry.startedAt - this.#lastActivityAt >= this.#reopenAfterMs) this.#dismissedByUser = false;
    this.#lastActivityAt = entry.startedAt;
    this.#entries.unshift(entry);
    this.#entries.length = Math.min(this.#entries.length, this.#max);
    void this.#render();
    return async (result: ToolResult) => {
      entry.state = outcomeState(result);
      entry.finishedAt = this.#now();
      this.#lastActivityAt = entry.finishedAt;
      const seconds = (entry.finishedAt - entry.startedAt) / 1000;
      entry.detail = entry.state === "done"
        ? `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`
        : entry.state === "waiting"
          ? "Waiting for your approval"
          : (result.error?.code ?? "failed").slice(0, 60);
      await this.#render();
    };
  }

  /**
   * Newest-first display list. Runs of finished entries with the same label, or
   * of finished observation-only calls, collapse into one row with a count.
   * Failed, waiting, halted and running entries never merge, and the audit log
   * is unaffected: this only keeps a long run readable.
   */
  entries(): OverlayTimelineEntry[] {
    const rows: Array<{ entry: Entry; count: number }> = [];
    for (const entry of this.#entries) {
      const last = rows[rows.length - 1];
      const mergeable = last !== undefined && entry.state === "done" && last.entry.state === "done"
        && (entry.label === last.entry.label || (entry.observe && last.entry.observe));
      if (mergeable) last.count += 1;
      else rows.push({ entry, count: 1 });
    }
    return rows.map(({ entry, count }) => ({
      label: count === 1 ? entry.label : `${entry.observe ? "Looked at screen" : entry.label} ×${count}`,
      state: entry.state,
      time: this.#clock(entry.startedAt),
      ...(entry.detail === undefined ? {} : { detail: entry.detail })
    }));
  }

  widget(): OverlayWidget {
    const components: OverlayWidgetComponent[] = [];
    const alerts = this.#alerts;
    if (alerts.stopped) {
      components.push({ type: "status_badge", status: "danger", text: "Stopped" });
      components.push({ type: "warning", text: "Actions are blocked. Resume from the task card or run: osseo agent resume --stop" });
    } else if (alerts.attention !== undefined) {
      components.push({ type: "status_badge", status: "warning", text: "Waiting for you" });
      components.push({ type: "warning", text: alerts.attention.source === "osseo" ? "Osseo needs approval: press Approve on the approval card, or run osseo confirmations." : `${alerts.attention.source} is asking for permission in its terminal.` });
    } else if (alerts.paused) {
      components.push({ type: "status_badge", status: "warning", text: "Paused" });
    } else {
      const running = this.#entries.some((entry) => entry.state === "running");
      components.push({ type: "status_badge", status: running ? "info" : "neutral", text: running ? "Working" : "Idle" });
    }
    components.push({ type: "timeline", entries: this.entries() });
    return {
      widgetId: this.#widgetId,
      title: "Agent activity",
      components,
      placement: "top_right",
      style: { semantic: alerts.stopped ? "danger" : alerts.attention !== undefined || alerts.paused ? "warning" : "info", elevation: "low" },
      interaction: { interactive: true, focus: "never", dismissible: true, allowedEvents: ["dismissed"] },
      sensitivity: "public",
      ttlMs: 300_000,
      persistent: true
    };
  }

  /** The task is over: close the dock and clear its history so the next task starts empty. */
  async reset(): Promise<void> {
    this.#entries.length = 0;
    this.#alerts = { stopped: false, paused: false };
    this.#dismissedByUser = false;
    await this.#hide();
  }

  async close(): Promise<void> {
    this.#disposed = true;
    if (this.#alertTimer !== undefined) clearInterval(this.#alertTimer);
    if (this.#retryTimer !== undefined) clearTimeout(this.#retryTimer);
    await this.#renderQueue.catch(() => undefined);
  }

  async #tick(): Promise<void> {
    if (this.#disposed) return;
    await this.#pollClose();
    await this.#refreshAlerts();
    // The session moved to the background with the panel up: take it down (and give the dock space back).
    if (this.#started && this.#quiet()) await this.#render();
    await this.#hideWhenIdle();
  }

  async #pollClose(): Promise<void> {
    if (!this.#started) return;
    try {
      const events = await this.#manager.pollEvents(this.#widgetId);
      if (!events.some((event) => event.event === "dismissed" || event.event === "hide")) return;
      this.#dismissedByUser = true;
      await this.#hide();
    } catch {
      /* Event polling is best effort. */
    }
  }

  async #refreshAlerts(): Promise<void> {
    if (this.#readAlerts === undefined) return;
    try {
      const next = await this.#readAlerts();
      if (JSON.stringify(next) === JSON.stringify(this.#alerts)) return;
      // A new approval wait is important enough to override a closed timeline.
      if (next.attention !== undefined && this.#alerts.attention === undefined) this.#dismissedByUser = false;
      this.#alerts = next;
      // Surface stop/approval state even before the first action of a session.
      await this.#render();
    } catch {
      /* Alerts are advisory. */
    }
  }

  async #hideWhenIdle(): Promise<void> {
    if (!this.#started || this.#idleHideMs <= 0) return;
    const alerts = this.#alerts;
    if (alerts.attention !== undefined || alerts.stopped || alerts.paused) return;
    if (this.#entries.some((entry) => entry.state === "running" || entry.state === "waiting")) return;
    if (this.#now() - this.#lastActivityAt < this.#idleHideMs) return;
    await this.#hide();
  }

  async #hide(): Promise<void> {
    this.#renderQueue = this.#renderQueue.catch(() => undefined).then(async () => {
      if (!this.#started) return;
      this.#started = false;
      // Dismissing the last dock card lets the renderer release the reserved screen space.
      await this.#manager.dismiss(this.#widgetId).catch(() => undefined);
    });
    await this.#renderQueue;
  }

  async #render(): Promise<void> {
    this.#renderQueue = this.#renderQueue.catch(() => undefined).then(async () => {
      if (this.#disposed || this.#dismissedByUser) return;
      // Nothing to show and nobody waiting, or the session works in the background (its work is not on this screen):
      // no card, and a card already up goes away, so the reserved dock space is given back. A stale "Waiting for
      // you" stayed up after the wait ended and kept 18% of the screen.
      const alerts = this.#alerts;
      const empty = this.#entries.length === 0 && alerts.attention === undefined && !alerts.stopped && !alerts.paused;
      if (empty || this.#quiet()) {
        if (this.#started) {
          this.#started = false;
          await this.#manager.dismiss(this.#widgetId).catch(() => undefined);
        }
        return;
      }
      const widget = this.widget();
      const result = this.#started ? await this.#manager.updateWidget(widget) : await this.#manager.showWidget(widget);
      if (result.ok) {
        this.#started = true;
        return;
      }
      // Rejected while a screenshot holds surfaces suppressed: paint again once it is done.
      if (this.#retryTimer === undefined) {
        this.#retryTimer = setTimeout(() => { this.#retryTimer = undefined; void this.#render(); }, 300);
        const timer = this.#retryTimer as unknown as { unref?: () => void };
        timer.unref?.();
      }
    }).catch(() => undefined);
    await this.#renderQueue;
  }
}
