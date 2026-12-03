import type { OverlayManager } from "@osseo/app-overlay";
import type { OverlayPlacement, OverlayTargetBinding, OverlayWidget, OverlayWidgetComponent, RiskLevel, ToolResult } from "@osseo/core";

export type ToolActionPhase = "running" | "paused" | "waiting_approval" | "preview" | "done" | "halted" | "error";

export interface ToolActionTarget {
  x: number;
  y: number;
  width?: number;
  height?: number;
  windowId?: string;
}

export interface ToolActionInput {
  tool: string;
  summary: string;
  riskLevel: RiskLevel;
  target?: ToolActionTarget;
  step?: { index: number; total: number };
  dryRun?: boolean;
}

export interface ToolActionStatus {
  started: boolean;
  visible: boolean;
  hidden: boolean;
  error?: string;
}

export interface ToolActionHandle {
  finish(result: ToolResult): Promise<ToolActionStatus>;
}

export interface ToolActionOverlayOptions {
  widgetId?: string;
  placement?: OverlayPlacement;
  persistent?: boolean;
  autoHideMs?: number;
  heartbeatMs?: number;
  eventPollMs?: number;
  showTimeoutMs?: number;
  minDisplayMs?: number;
  compact?: boolean;
  /** `"always"` keeps a gray edge frame up between actions (it is made of thin strips, not a full-screen window). */
  frame?: boolean | "always";
  /** Wait between attempts when the first always-on frame could not be shown (default 2 s). */
  frameRetryMs?: number;
  /** With `frame: "always"`: the gray frame goes away after this long with no action (default 120 s, 0 keeps it up). */
  frameIdleMs?: number;
  targetRing?: boolean;
  targetRingLeadMs?: number;
  targetRingDurationMs?: number;
  now?: () => number;
  onPause?: () => Promise<void> | void;
  onResume?: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
  isPaused?: () => Promise<boolean> | boolean;
  /** While this returns true the card stays up between actions (for example while a task is open). */
  holdVisible?: () => boolean;
}

interface ActiveAction {
  id: string;
  tool: string;
  summary: string;
  riskLevel: RiskLevel;
  startedAt: number;
  step?: { index: number; total: number };
  target?: ToolActionTarget;
}

interface LastAction {
  tool: string;
  summary: string;
  riskLevel: RiskLevel;
  phase: Exclude<ToolActionPhase, "running">;
  errorCode?: string;
  elapsedMs: number;
  step?: { index: number; total: number };
  target?: ToolActionTarget;
}

const BADGES: Record<ToolActionPhase, { status: "neutral" | "info" | "success" | "warning" | "danger"; text: string }> = {
  running: { status: "info", text: "Running" },
  paused: { status: "warning", text: "Paused" },
  waiting_approval: { status: "warning", text: "Waiting for approval" },
  preview: { status: "info", text: "Preview ready" },
  done: { status: "success", text: "Done" },
  halted: { status: "warning", text: "Halted" },
  error: { status: "danger", text: "Failed" }
};

const HALT_CODES = new Set(["emergency_stop_requested", "human_takeover_active", "pause_requested", "safety_blocked"]);
const SCREEN_CAPTURE_TOOLS = new Set(["desktop.screenshot", "vision.find_text_on_screen"]);
const POINTER_TOOLS = new Set(["desktop.click", "desktop.pointer"]);

function elapsedLabel(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}` : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function riskLabel(risk: RiskLevel): string {
  return risk.toUpperCase();
}

function safeToolName(tool: string): string {
  return tool.replace(/[\r\n\t]/g, " ").slice(0, 150);
}

function safeDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  const normalized = detail.replace(/\s+/g, " ").trim();
  return normalized.length === 0 ? undefined : normalized.slice(0, 300);
}

function settlePhase(result: ToolResult): Exclude<ToolActionPhase, "running"> {
  const code = result.error?.code;
  if (code === "confirmation_required") return "waiting_approval";
  if (code !== undefined && HALT_CODES.has(code)) return "halted";
  if (!result.ok) return "error";
  if (result.preview === true) return "preview";
  return "done";
}

/** One in-place status card for every state-changing Osseo action.
 * The card is best-effort: renderer failures never change tool outcomes. */
export class ToolActionOverlay {
  readonly #manager: OverlayManager;
  readonly #widgetId: string;
  readonly #placement: OverlayPlacement;
  readonly #persistent: boolean;
  readonly #autoHideMs: number;
  readonly #heartbeatMs: number;
  readonly #eventPollMs: number;
  readonly #showTimeoutMs: number;
  readonly #approvalShowTimeoutMs: number;
  readonly #minDisplayMs: number;
  readonly #compact: boolean;
  readonly #frame: boolean;
  readonly #frameAlways: boolean;
  readonly #targetRing: boolean;
  readonly #targetRingLeadMs: number;
  readonly #targetRingDurationMs: number;
  readonly #now: () => number;
  readonly #onPause: (() => Promise<void> | void) | undefined;
  readonly #onResume: (() => Promise<void> | void) | undefined;
  readonly #onStop: (() => Promise<void> | void) | undefined;
  readonly #isPaused: (() => Promise<boolean> | boolean) | undefined;
  readonly #holdVisible: (() => boolean) | undefined;
  readonly #active = new Map<string, ActiveAction>();
  #last: LastAction | undefined;
  #renderQueue: Promise<void> = Promise.resolve();
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #eventPoll: ReturnType<typeof setInterval> | undefined;
  #autoHide: ReturnType<typeof setTimeout> | undefined;
  #started = false;
  #visible = false;
  #visibleSince: number | undefined;
  #hiddenByOperator = false;
  #paused = false;
  #stopRequested = false;
  #controlError: string | undefined;
  #lastRenderError: string | undefined;
  #showTimedOut = false;
  #polling = false;
  #disposed = false;
  #sequence = 0;
  #frameStarted = false;
  #framePhase: ToolActionPhase | undefined;
  #framePromise: Promise<void> | undefined;
  #frameGeneration = 0;
  #ringVisible = false;
  /** Until when a ring may be on screen; a window capture clears surfaces only while this is in the future. */
  #ringUntil = 0;
  #frameKeepAlive: ReturnType<typeof setInterval> | undefined;
  readonly #frameRetryMs: number;
  readonly #frameIdleMs: number;
  #frameIdleTimer: ReturnType<typeof setTimeout> | undefined;
  #frameIdleHidden = false;
  /** True from a show request until the frame is taken down on purpose; a slow older show must not dismiss a newer one. */
  #frameWanted = false;
  #ringGeneration = 0;

  constructor(manager: OverlayManager, options: ToolActionOverlayOptions = {}) {
    this.#manager = manager;
    this.#widgetId = options.widgetId ?? "osseo-action";
    this.#placement = options.placement ?? "top_right";
    this.#persistent = options.persistent ?? true;
    this.#autoHideMs = options.autoHideMs ?? 15_000;
    this.#heartbeatMs = Math.max(250, options.heartbeatMs ?? 1_000);
    this.#eventPollMs = Math.max(100, options.eventPollMs ?? 350);
    this.#showTimeoutMs = Math.max(1, options.showTimeoutMs ?? 150);
    this.#approvalShowTimeoutMs = Math.max(this.#showTimeoutMs, 1_500);
    this.#minDisplayMs = Math.max(0, options.minDisplayMs ?? 400);
    this.#compact = options.compact ?? false;
    const frameOption = options.frame ?? true;
    this.#frame = frameOption !== false;
    this.#frameAlways = frameOption === "always";
    this.#frameRetryMs = Math.max(1, options.frameRetryMs ?? 2_000);
    this.#frameIdleMs = Math.max(0, options.frameIdleMs ?? 120_000);
    this.#targetRing = options.targetRing ?? true;
    this.#targetRingLeadMs = Math.max(0, Math.min(600, options.targetRingLeadMs ?? 150));
    this.#targetRingDurationMs = Math.max(200, Math.min(2_000, options.targetRingDurationMs ?? 600));
    this.#now = options.now ?? (() => Date.now());
    this.#onPause = options.onPause;
    this.#onResume = options.onResume;
    this.#onStop = options.onStop;
    this.#isPaused = options.isPaused;
    this.#holdVisible = options.holdVisible;
  }

  async begin(input: ToolActionInput): Promise<ToolActionHandle> {
    if (this.#disposed) return this.#noopHandle();
    this.#hiddenByOperator = false;
    this.#stopRequested = false;
    this.#controlError = undefined;
    this.#clearAutoHide();
    if (this.#isPaused) {
      try { this.#paused = await this.#isPaused(); } catch { /* Keep the last known pause state. */ }
    }
    const action: ActiveAction = {
      id: `action_${++this.#sequence}`,
      tool: safeToolName(input.tool),
      summary: safeDetail(input.summary) ?? "Working",
      riskLevel: input.riskLevel,
      startedAt: this.#now(),
      ...(input.step === undefined ? {} : { step: input.step }),
      ...(input.target === undefined ? {} : { target: input.target })
    };
    this.#active.set(action.id, action);
    this.#startHeartbeat();
    this.#startEventPoll();
    this.#framePhase = undefined;
    this.#cancelFrameIdle();
    // Paint the card first. Frame/ring are visual hints and must not consume
    // the bounded first-paint budget on a cold GTK renderer. The ring request
    // is still issued before begin() returns, so the governed handler cannot
    // run before the target hint has had its lead interval.
    const cardPaint = this.#renderWithinBudget();
    await cardPaint;
    // Capture tools clear every surface right after begin(); painting a frame
    // only to erase it again would flicker and race the capture.
    if (this.#frame && !SCREEN_CAPTURE_TOOLS.has(action.tool)) void this.#showFrame("info", false);
    const ringPaint = this.#targetRing && input.target !== undefined && input.dryRun !== true
      ? this.#showTargetRing(input.target)
      : Promise.resolve();
    if (this.#targetRing && input.target !== undefined && input.dryRun !== true && this.#targetRingLeadMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.#targetRingLeadMs));
    }
    await ringPaint.catch(() => undefined);

    let settled = false;
    return {
      finish: async (result: ToolResult): Promise<ToolActionStatus> => {
        if (settled) return this.#status();
        settled = true;
        this.#active.delete(action.id);
        if (this.#hiddenByOperator || this.#disposed) return this.#status();
        const phase = settlePhase(result);
        this.#last = {
          tool: action.tool,
          summary: action.summary,
          riskLevel: result.riskLevel,
          phase,
          ...(result.error?.code === undefined ? {} : { errorCode: result.error.code }),
          elapsedMs: Math.max(0, this.#now() - action.startedAt),
          ...(action.step === undefined ? {} : { step: action.step }),
          ...(action.target === undefined ? {} : { target: action.target })
        };
        const needsOperator = phase === "waiting_approval" || phase === "halted" || phase === "error";
        if (this.#active.size === 0) {
          this.#stopHeartbeat();
          if (!this.#paused && !this.#stopRequested && !needsOperator) this.#scheduleAutoHide();
        } else {
          this.#startHeartbeat();
        }
        void this.#syncFrame(this.#currentPhase());
        // A green pulse where the pointer action landed confirms it happened
        // there; the blue ring before the handler only announced the target.
        if (phase === "done" && this.#targetRing && action.target !== undefined && POINTER_TOOLS.has(action.tool)) {
          void this.#showTargetRing(action.target, "success");
        }
        if (!needsOperator && this.#visibleSince !== undefined) {
          const remaining = this.#minDisplayMs - (this.#now() - this.#visibleSince);
          if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining));
        }
        await this.#renderWithinBudget(phase === "waiting_approval" ? this.#approvalShowTimeoutMs : this.#showTimeoutMs);
        return this.#status();
      }
    };
  }

  snapshot(): {
    active: number;
    phase: ToolActionPhase;
    tool?: string;
    title?: string;
    started: boolean;
    visible: boolean;
    hidden: boolean;
    paused: boolean;
    stopRequested: boolean;
    showTimedOut: boolean;
    lastRenderError?: string;
  } {
    const phase = this.#currentPhase();
    const current = this.#currentAction();
    const tool = current?.tool ?? this.#last?.tool;
    return {
      active: this.#active.size,
      phase,
      ...(tool === undefined ? {} : { tool }),
      ...(this.#started ? { title: this.#widget().title } : {}),
      started: this.#started,
      visible: this.#started && this.#visible && !this.#hiddenByOperator && !this.#showTimedOut,
      hidden: this.#hiddenByOperator,
      paused: this.#paused,
      stopRequested: this.#stopRequested,
      showTimedOut: this.#showTimedOut,
      ...(this.#lastRenderError === undefined ? {} : { lastRenderError: this.#lastRenderError })
    };
  }

  #status(): ToolActionStatus {
    const snapshot = this.snapshot();
    if (snapshot.hidden) return { started: snapshot.started, visible: false, hidden: true };
    const error = snapshot.lastRenderError
      ?? (snapshot.showTimedOut ? "overlay_show_timeout" : undefined)
      ?? (snapshot.started && !snapshot.visible ? "overlay_not_visible" : undefined);
    return {
      started: snapshot.started,
      visible: snapshot.visible,
      hidden: false,
      ...(error === undefined ? {} : { error })
    };
  }

  async refresh(): Promise<void> {
    await this.#render();
  }

  /**
   * `frame: "always"`: put up the quiet gray frame now and keep it up for as long as this overlay lives. The renderer
   * expires a primitive after at most 5 minutes, so the frame is shown again before that.
   */
  async startFrame(): Promise<void> {
    if (!this.#frameAlways || this.#disposed || this.#hiddenByOperator) return;
    await this.#showFrame("neutral", false);
    // A cold renderer can refuse the first show. Try again every 2 s for up to 30 s instead of waiting for the refresh.
    for (let attempt = 0; attempt < 15 && !this.#frameStarted && !this.#disposed && this.#active.size === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, this.#frameRetryMs));
      if (!this.#frameStarted && this.#active.size === 0 && !this.#disposed) await this.#showFrame("neutral", false);
    }
    if (this.#active.size === 0) this.#armFrameIdle();
    if (this.#frameKeepAlive === undefined) {
      this.#frameKeepAlive = setInterval(() => {
        if (this.#disposed || (this.#frameIdleHidden && this.#active.size === 0)) return;
        const phase = this.#active.size > 0 ? this.#framePhase : undefined;
        void this.#showFrame(phase === undefined ? "neutral" : this.#semanticFor(phase), false).catch(() => undefined);
      }, 120_000);
      this.#frameKeepAlive.unref?.();
    }
  }

  /** True while a target ring may still be on screen. */
  ringActive(): boolean {
    return this.#ringUntil > this.#now();
  }

  /** A pause was just set (for example by a guard): keep the card up with Resume until someone acts. */
  async notePaused(): Promise<void> {
    this.#paused = true;
    this.#clearAutoHide();
    await this.#render();
  }

  async dismiss(): Promise<void> {
    this.#stopHeartbeat();
    this.#stopEventPoll();
    this.#clearAutoHide();
    this.#active.clear();
    this.#last = undefined;
    this.#hiddenByOperator = false;
    this.#stopRequested = false;
    this.#controlError = undefined;
    this.#lastRenderError = undefined;
    this.#showTimedOut = false;
    this.#setVisibility(false);
    await this.#hideFrame();
    await this.#hideRing();
    if (!this.#started) return;
    this.#started = false;
    try {
      await this.#manager.dismiss(this.#widgetId);
    } catch {
      /* Dismissal is best effort. */
    }
  }

  async close(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#cancelFrameIdle();
    await this.dismiss();
  }

  #noopHandle(): ToolActionHandle {
    return { finish: async (): Promise<ToolActionStatus> => ({ started: false, visible: false, hidden: false }) };
  }

  #currentAction(): ActiveAction | undefined {
    return [...this.#active.values()].sort((a, b) => a.startedAt - b.startedAt).at(-1);
  }

  #currentPhase(): ToolActionPhase {
    if (this.#stopRequested) return "halted";
    if (this.#paused) return "paused";
    if (this.#active.size > 0) return "running";
    return this.#last?.phase ?? "running";
  }

  #detailText(phase: ToolActionPhase, current: ActiveAction | undefined): string {
    const raw = current?.summary ?? this.#last?.summary ?? "Working";
    // "Click" then "No action executed." read as one phrase: end the summary as a sentence first.
    const summary = /[.!?]$/.test(raw) ? raw : `${raw}.`;
    if (phase === "paused") return `${summary} Paused by the operator. Resume to allow the next state-changing action.`;
    if (phase === "waiting_approval") return `${summary} No action executed. Run "osseo confirmations" to review and approve.`;
    if (phase === "preview") return `${summary} No action executed.`;
    if (phase === "halted" && this.#stopRequested) return `${summary} Stop requested. The current action may finish, but no new state-changing action will start.`;
    if (phase === "halted") return `${summary} Halted by the operator or safety policy.`;
    if (phase === "error") return `${summary} ${this.#last?.errorCode ?? "Action failed."}`;
    return summary;
  }

  #widget(): OverlayWidget {
    const phase = this.#currentPhase();
    const current = this.#currentAction();
    const badge = BADGES[phase];
    const tool = current?.tool ?? this.#last?.tool ?? "action";
    const risk = current?.riskLevel ?? this.#last?.riskLevel ?? "medium";
    const step = current?.step ?? this.#last?.step;
    const stepLabel = step === undefined ? undefined : `Step ${Math.min(step.total, step.index + 1)}/${step.total}`;
    const elapsed = current === undefined
      ? (this.#last?.elapsedMs ?? 0)
      : Math.max(...[...this.#active.values()].map((action) => Math.max(0, this.#now() - action.startedAt)));
    const components: OverlayWidgetComponent[] = [
      { type: "status_badge", status: badge.status, text: this.#compact && risk === "high" ? `${badge.text} · ${riskLabel(risk)}` : badge.text },
      { type: "text", text: this.#detailText(phase, current) }
    ];
    if (phase === "waiting_approval") components.push({ type: "warning", text: "Approval required. Press Approve on the approval card, or run: osseo confirmations" });
    if (phase === "paused") components.push({ type: "warning", text: "Paused. Press Resume here, or run: osseo agent resume" });
    if (phase === "halted" && this.#stopRequested) components.push({ type: "warning", text: "Stop is active. Dismiss this card or run: osseo agent resume --stop" });
    if (this.#controlError !== undefined) components.push({ type: "warning", text: this.#controlError });
    if (this.#active.size > 1) components.push({ type: "key_value", key: "Actions", value: `${this.#active.size} running` });
    if (stepLabel !== undefined && !this.#compact) components.push({ type: "key_value", key: "Step", value: stepLabel.replace("Step ", "") });
    if (!this.#compact) {
      // Routine risk levels are noise for the person; only a high-risk action says so.
      if (risk === "high") components.push({ type: "key_value", key: "Risk", value: riskLabel(risk) });
      // A quick action's "0:00" says nothing; the time shows once an action takes a while.
      if (elapsed >= 1_000) components.push({ type: "key_value", key: "Elapsed", value: elapsedLabel(elapsed) });
    }
    for (const [label, event] of this.#buttons(phase)) components.push({ type: "button", label, event });
    const title = phase === "waiting_approval"
      ? "Osseo · Approval required"
      : phase === "paused"
        ? "Osseo · Paused"
        : phase === "halted"
          ? "Osseo · Halted"
          : this.#active.size > 1
            ? `Osseo · ${this.#active.size} actions running`
            : stepLabel !== undefined
              ? `Osseo · ${stepLabel}`
              // The detail line already names the action in words; the internal tool name means nothing to the person.
              : "Osseo";
    return {
      widgetId: this.#widgetId,
      title,
      components,
      placement: this.#placement,
      style: { semantic: phase === "error" ? "danger" : phase === "waiting_approval" || phase === "paused" || phase === "halted" ? "warning" : "info", elevation: phase === "waiting_approval" ? "high" : "medium" },
      interaction: { interactive: true, focus: "never", dismissible: true, allowedEvents: ["pause", "resume", "emergency_stop_requested", "dismissed"] },
      sensitivity: "public",
      ttlMs: 300_000,
      ...(this.#persistent ? { persistent: true } : {})
      ,...(current?.target === undefined && this.#last?.target === undefined ? {} : {
        target: this.#targetBinding(current?.target ?? this.#last?.target!)
      })
    };
  }

  #targetBinding(target: ToolActionTarget): OverlayTargetBinding {
    const expiresAt = new Date(Date.now() + this.#targetRingDurationMs + this.#targetRingLeadMs + 1_000).toISOString();
    return { kind: "screen_point", point: { x: Math.round(target.x), y: Math.round(target.y) }, trusted: true, expiresAt };
  }

  #buttons(phase: ToolActionPhase): Array<[string, "pause" | "resume" | "emergency_stop_requested" | "dismissed"]> {
    if (this.#stopRequested) return [["Dismiss", "dismissed"]];
    if (phase === "paused") return [["Resume", "resume"], ["Stop", "emergency_stop_requested"], ...(this.#active.size === 0 ? [["Dismiss", "dismissed"] as [string, "dismissed"]] : [])];
    if (phase === "running") return [["Pause", "pause"], ["Stop", "emergency_stop_requested"]];
    if (phase === "waiting_approval") return [["Stop", "emergency_stop_requested"], ["Dismiss", "dismissed"]];
    // Halted: nothing runs, so Pause means nothing. Resuming is in the terminal (see the card's text).
    if (phase === "halted") return [["Dismiss", "dismissed"]];
    return [["Pause", "pause"], ["Dismiss", "dismissed"]];
  }

  #frameOverlayId(): string {
    return `${this.#widgetId}-frame`;
  }

  #ringOverlayId(): string {
    return `${this.#widgetId}-ring`;
  }

  #cancelFrameIdle(): void {
    if (this.#frameIdleTimer !== undefined) { clearTimeout(this.#frameIdleTimer); this.#frameIdleTimer = undefined; }
    this.#frameIdleHidden = false;
  }

  /** After the last action, the quiet gray frame is removed once nothing has happened for `frameIdleMs`. */
  #armFrameIdle(): void {
    if (this.#frameIdleMs <= 0 || this.#disposed) return;
    if (this.#frameIdleTimer !== undefined) clearTimeout(this.#frameIdleTimer);
    this.#frameIdleTimer = setTimeout(() => {
      this.#frameIdleTimer = undefined;
      if (this.#disposed || this.#active.size > 0) return;
      this.#frameIdleHidden = true;
      this.#frameWanted = false;
      this.#frameGeneration++;
      this.#framePromise = undefined;
      this.#framePhase = undefined;
      this.#frameStarted = false;
      void this.#manager.dismiss(this.#frameOverlayId()).catch(() => undefined);
    }, this.#frameIdleMs);
    this.#frameIdleTimer.unref?.();
  }

  async #showFrame(semantic: "neutral" | "info" | "success" | "warning" | "danger", animated: boolean): Promise<void> {
    const generation = ++this.#frameGeneration;
    this.#frameWanted = true;
    const promise = (async () => {
      try {
        const result = await this.#manager.showPrimitive({
          overlayId: this.#frameOverlayId(),
          type: "frame",
          style: { semantic },
          ...(animated ? { animation: { kind: "pulse", durationMs: 1_200, repeatCount: 3, reducedMotion: "fade" } } : {}),
          sensitivity: "public",
          ttlMs: 300_000
        });
        if (generation === this.#frameGeneration) {
          this.#frameStarted = result.ok;
        } else if (result.ok && !this.#frameWanted) {
          try { await this.#manager.dismiss(this.#frameOverlayId()); } catch { /* Best effort. */ }
        }
      } catch {
        if (generation === this.#frameGeneration) this.#frameStarted = false;
      }
    })();
    this.#framePromise = promise;
    await promise;
  }

  async #syncFrame(phase: ToolActionPhase): Promise<void> {
    if (!this.#frame) return;
    if (this.#framePromise !== undefined) await this.#framePromise;
    if (!this.#frameStarted) return;
    if (this.#framePhase === phase) return;
    this.#framePhase = phase;
    await this.#showFrame(this.#semanticFor(phase), phase === "waiting_approval" || phase === "paused" || phase === "halted");
  }

  #semanticFor(phase: ToolActionPhase): "info" | "success" | "warning" | "danger" {
    return phase === "error" ? "danger" : phase === "waiting_approval" || phase === "paused" || phase === "halted" ? "warning" : phase === "done" ? "success" : "info";
  }

  async #hideFrame(): Promise<void> {
    if (this.#frameAlways && !this.#disposed) {
      // "always": between actions the frame goes back to quiet gray instead of disappearing.
      this.#framePhase = undefined;
      this.#frameIdleHidden = false;
      await this.#showFrame("neutral", false);
      this.#armFrameIdle();
      return;
    }
    if (this.#frameKeepAlive !== undefined) { clearInterval(this.#frameKeepAlive); this.#frameKeepAlive = undefined; }
    this.#frameWanted = false;
    this.#frameGeneration++;
    this.#framePromise = undefined;
    this.#framePhase = undefined;
    this.#frameStarted = false;
    try {
      await this.#manager.dismiss(this.#frameOverlayId());
    } catch {
      /* Frame dismissal is best effort. */
    }
  }

  async #showTargetRing(target: ToolActionTarget, semantic: "info" | "success" = "info"): Promise<void> {
    const generation = ++this.#ringGeneration;
    const ttl = this.#targetRingDurationMs + this.#targetRingLeadMs + 500;
    const expiresAt = new Date(Date.now() + ttl).toISOString();
    this.#ringUntil = this.#now() + ttl;
    const binding: OverlayTargetBinding = target.width !== undefined && target.height !== undefined && target.windowId !== undefined
      ? { kind: "window_region", windowId: target.windowId, bounds: { x: Math.round(target.x), y: Math.round(target.y), width: Math.max(1, Math.round(target.width)), height: Math.max(1, Math.round(target.height)) }, expiresAt }
      : { kind: "screen_point", point: { x: Math.round(target.x), y: Math.round(target.y) }, trusted: true, expiresAt };
    try {
      const result = await this.#manager.showPrimitive({
        overlayId: this.#ringOverlayId(),
        type: "target_ring",
        target: binding,
        style: { semantic },
        animation: { kind: "pulse", durationMs: this.#targetRingDurationMs, repeatCount: 1, reducedMotion: "fade" },
        sensitivity: "public",
        ttlMs: ttl
      });
      if (generation === this.#ringGeneration) {
        this.#ringVisible = result.ok;
      } else if (result.ok) {
        try { await this.#manager.dismiss(this.#ringOverlayId()); } catch { /* Best effort. */ }
      }
    } catch {
      if (generation === this.#ringGeneration) this.#ringVisible = false;
    }
  }

  async #hideRing(): Promise<void> {
    this.#ringUntil = 0;
    this.#ringGeneration++;
    this.#ringVisible = false;
    try {
      await this.#manager.dismiss(this.#ringOverlayId());
    } catch {
      /* Ring dismissal is best effort. */
    }
  }

  async #renderWithinBudget(timeoutMs = this.#showTimeoutMs): Promise<void> {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
      const unref = timer as unknown as { unref?: () => void };
      if (typeof unref.unref === "function") unref.unref();
    });
    await Promise.race([this.#render(), budget]);
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) this.#showTimedOut = true;
  }

  async #rendererVisible(): Promise<boolean> {
    try {
      return (await this.#manager.capabilities()).visible === true;
    } catch {
      return false;
    }
  }

  #setVisibility(visible: boolean): void {
    if (visible && !this.#visible) this.#visibleSince = this.#now();
    if (!visible) this.#visibleSince = undefined;
    this.#visible = visible;
  }

  async #render(): Promise<void> {
    this.#renderQueue = this.#renderQueue.catch(() => undefined).then(async () => {
      if (this.#disposed || this.#hiddenByOperator) return;
      const widget = this.#widget();
      try {
        if (!this.#started) {
          const shown = await this.#manager.showWidget(widget);
          if (shown.ok) {
            this.#started = true;
            this.#setVisibility(await this.#rendererVisible());
            this.#lastRenderError = undefined;
            this.#showTimedOut = false;
          } else {
            this.#setVisibility(false);
            this.#lastRenderError = shown.errors[0] ?? "overlay_show_failed";
          }
          return;
        }
        const result = await this.#manager.updateWidget(widget);
        if (!result.ok && result.reason === "overlay_not_found") {
          const shown = await this.#manager.showWidget(widget);
          if (shown.ok) {
            this.#started = true;
            this.#setVisibility(await this.#rendererVisible());
            this.#lastRenderError = undefined;
            this.#showTimedOut = false;
          } else {
            this.#setVisibility(false);
            this.#lastRenderError = shown.errors[0] ?? "overlay_show_failed";
          }
          return;
        }
        if (result.ok) {
          this.#setVisibility(await this.#rendererVisible());
          this.#lastRenderError = undefined;
          this.#showTimedOut = false;
        } else {
          this.#setVisibility(false);
          this.#lastRenderError = result.reason || "overlay_update_failed";
        }
      } catch {
        this.#lastRenderError = "overlay_render_failed";
      }
    });
    await this.#renderQueue;
  }

  async #pollOperatorEvents(): Promise<void> {
    if (this.#disposed || this.#hiddenByOperator || this.#polling) return;
    this.#polling = true;
    try {
      if (this.#isPaused) {
        const paused = await this.#isPaused();
        if (paused !== this.#paused) {
          this.#paused = paused;
          await this.#render();
          void this.#syncFrame(this.#currentPhase());
        }
      }
      const events = await this.#manager.pollEvents(this.#widgetId);
      for (const event of events) {
        if (event.overlayId !== this.#widgetId) continue;
        if (event.event === "hide" || event.event === "dismissed") {
          await this.#hideByOperator();
          return;
        }
        if (event.event === "pause") {
          if (this.#paused) continue;
          this.#paused = true;
          this.#controlError = undefined;
          try { await this.#onPause?.(); } catch {
            this.#paused = false;
            this.#controlError = "Pause request failed. State-changing actions may still run.";
          }
          await this.#render();
          void this.#syncFrame(this.#currentPhase());
          return;
        }
        if (event.event === "resume") {
          if (!this.#paused) continue;
          this.#paused = false;
          this.#controlError = undefined;
          try { await this.#onResume?.();           } catch {
            this.#paused = true;
            this.#controlError = "Resume request failed. The pause may still be active.";
          }
          await this.#render();
          void this.#syncFrame(this.#currentPhase());
          return;
        }
        if (event.event === "emergency_stop_requested" || event.event === "cancel" || event.event === "cancelled") {
          if (this.#stopRequested) continue;
          this.#stopRequested = true;
          this.#controlError = undefined;
          try { await this.#onStop?.(); } catch {
            this.#stopRequested = false;
            this.#controlError = "Stop request failed. State-changing actions may still run.";
          }
          await this.#render();
          void this.#syncFrame(this.#currentPhase());
          return;
        }
      }
    } catch {
      /* Event polling is advisory; the card remains usable. */
    } finally {
      this.#polling = false;
    }
  }

  async #hideByOperator(): Promise<void> {
    this.#hiddenByOperator = true;
    this.#started = false;
    this.#setVisibility(false);
    this.#active.clear();
    this.#last = undefined;
    this.#stopHeartbeat();
    this.#stopEventPoll();
    this.#clearAutoHide();
    await this.#hideFrame();
    await this.#hideRing();
    try {
      await this.#manager.dismiss(this.#widgetId);
    } catch {
      /* GTK already removed the card locally when close was clicked. */
    }
  }

  #startHeartbeat(): void {
    if (this.#heartbeat !== undefined || this.#disposed) return;
    const interval = setInterval(() => {
      if (this.#disposed || this.#active.size === 0) return;
      void this.#render();
    }, this.#heartbeatMs);
    const unref = interval as unknown as { unref?: () => void };
    if (typeof unref.unref === "function") unref.unref();
    this.#heartbeat = interval;
  }

  #stopHeartbeat(): void {
    if (this.#heartbeat === undefined) return;
    clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
  }

  #startEventPoll(): void {
    if (this.#eventPoll !== undefined || this.#disposed || this.#hiddenByOperator) return;
    const interval = setInterval(() => void this.#pollOperatorEvents(), this.#eventPollMs);
    const unref = interval as unknown as { unref?: () => void };
    if (typeof unref.unref === "function") unref.unref();
    this.#eventPoll = interval;
  }

  #stopEventPoll(): void {
    if (this.#eventPoll === undefined) return;
    clearInterval(this.#eventPoll);
    this.#eventPoll = undefined;
  }

  #scheduleAutoHide(): void {
    if (this.#persistent || this.#disposed || this.#paused || this.#stopRequested) return;
    if (this.#holdVisible?.() === true) return;
    this.#clearAutoHide();
    const timer = setTimeout(() => {
      void (async () => {
        // Never hide a card the person still needs: a pause may have been set after the action finished.
        try { if (this.#isPaused !== undefined && await this.#isPaused()) { await this.notePaused(); return; } } catch { /* Fall through to hide. */ }
        await this.dismiss();
      })();
    }, Math.max(1_000, this.#autoHideMs));
    const unref = timer as unknown as { unref?: () => void };
    if (typeof unref.unref === "function") unref.unref();
    this.#autoHide = timer;
  }

  #clearAutoHide(): void {
    if (this.#autoHide === undefined) return;
    clearTimeout(this.#autoHide);
    this.#autoHide = undefined;
  }
}
