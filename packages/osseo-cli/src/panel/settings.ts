/*
 * The settings the control panel shows: one entry per config.json key a person may want to change, with its
 * choices, default and a plain sentence. Writes are validated twice: against this catalog, then by loading the
 * candidate file through the real config loader (see writeSetting in state.ts).
 */

export type SettingKind =
  | { kind: "choice"; options: Array<{ value: string | boolean; label: string }> }
  | { kind: "toggle" }
  | { kind: "number"; min: number; max: number; step?: number; unit?: string }
  | { kind: "text"; placeholder: string }
  | { kind: "list"; placeholder: string };

export interface SettingSpec {
  key: string;
  group: string;
  label: string;
  help: string;
  defaultValue: string | number | boolean | string[];
  /** When the change takes effect. */
  applies: "new_sessions" | "now";
  type: SettingKind;
}

export const SETTING_GROUPS = [
  { id: "where", title: "Where agents work" },
  { id: "screen", title: "On your screen" },
  { id: "approvals", title: "Approvals and attention" },
  { id: "agent", title: "Agent tools" },
  { id: "safety", title: "Safety" }
] as const;

export const SETTINGS: SettingSpec[] = [
  {
    key: "execution.placement", group: "where", label: "New sessions start", applies: "new_sessions", defaultValue: "foreground",
    help: "On your screen, or on a hidden desktop of their own that you watch in the Osseo agents window. A running session can be moved below, under Agents.",
    type: { kind: "choice", options: [{ value: "foreground", label: "On my screen" }, { value: "background", label: "In the background" }] }
  },
  {
    key: "execution.backgroundViewer", group: "where", label: "Open the agents window", applies: "new_sessions", defaultValue: true,
    help: "When an agent starts working in the background, open the window that shows every agent.",
    type: { kind: "toggle" }
  },
  {
    key: "execution.backgroundWindow", group: "where", label: "Background desktops", applies: "new_sessions", defaultValue: "hidden",
    help: "Hidden: only the agents window is on your screen. Visible: each background desktop also gets its own window.",
    type: { kind: "choice", options: [{ value: "hidden", label: "Hidden" }, { value: "visible", label: "Each in its own window" }] }
  },
  {
    key: "execution.yieldToUser", group: "where", label: "Wait while I type or move the mouse", applies: "new_sessions", defaultValue: true,
    help: "On your screen, the agent holds its input until you pause for a moment.",
    type: { kind: "toggle" }
  },
  {
    key: "execution.maxActionsPerTask", group: "where", label: "Pause after this many actions in a task", applies: "new_sessions", defaultValue: 500,
    help: "A safety budget; 0 turns it off.",
    type: { kind: "number", min: 0, max: 100000, step: 50 }
  },
  {
    key: "overlay.mode", group: "screen", label: "Show what the agent does", applies: "new_sessions", defaultValue: "always",
    help: "Cards and the side panel while an agent works on your screen.",
    type: { kind: "choice", options: [{ value: "always", label: "Every action" }, { value: "on_change", label: "Only changes" }, { value: "off", label: "Nothing" }] }
  },
  {
    key: "overlay.layout", group: "screen", label: "Layout", applies: "new_sessions", defaultValue: "dock",
    help: "Side panel (reserves a strip of the screen), a thin rail that opens on hover, or floating cards.",
    type: { kind: "choice", options: [{ value: "dock", label: "Side panel" }, { value: "rail", label: "Rail" }, { value: "ambient", label: "Floating" }] }
  },
  {
    key: "overlay.dockSide", group: "screen", label: "Panel side", applies: "new_sessions", defaultValue: "right",
    help: "Which edge of the screen the side panel uses.",
    type: { kind: "choice", options: [{ value: "right", label: "Right" }, { value: "left", label: "Left" }] }
  },
  {
    key: "overlay.dockWidthPercent", group: "screen", label: "Panel width", applies: "new_sessions", defaultValue: 18,
    help: "Share of the screen width the side panel takes while it is shown.",
    type: { kind: "number", min: 10, max: 40, step: 1, unit: "%" }
  },
  {
    key: "overlay.dockReserveSpace", group: "screen", label: "Keep windows out from under the panel", applies: "new_sessions", defaultValue: true,
    help: "Other windows shrink while the panel is shown, so it never covers them.",
    type: { kind: "toggle" }
  },
  {
    key: "overlay.frame", group: "screen", label: "Screen frame", applies: "new_sessions", defaultValue: false,
    help: "A thin coloured edge: around actions only, or always (gray when idle, blue while working, amber when waiting).",
    type: { kind: "choice", options: [{ value: false, label: "Off" }, { value: true, label: "During actions" }, { value: "always", label: "Always" }] }
  },
  {
    key: "overlay.targetRing", group: "screen", label: "Ring around click targets", applies: "new_sessions", defaultValue: false,
    help: "Shows where the agent is about to click.",
    type: { kind: "toggle" }
  },
  {
    key: "overlay.actionPill", group: "screen", label: "Pill at the top of the screen", applies: "new_sessions", defaultValue: false,
    help: "A small line naming the current action.",
    type: { kind: "toggle" }
  },
  {
    key: "overlay.reducedMotion", group: "screen", label: "Reduce motion", applies: "new_sessions", defaultValue: false,
    help: "No animation on cards, frame and ring.",
    type: { kind: "toggle" }
  },
  {
    key: "approvals.chat", group: "approvals", label: "Ask in the chat", applies: "new_sessions", defaultValue: true,
    help: "When an action needs your approval, the agent's app asks you directly (cards and this panel stay available).",
    type: { kind: "toggle" }
  },
  {
    key: "attention.sound", group: "approvals", label: "Chime while waiting for me", applies: "new_sessions", defaultValue: true,
    help: "A soft two-note chime repeats while an approval waits.",
    type: { kind: "toggle" }
  },
  {
    key: "attention.soundIntervalMs", group: "approvals", label: "Chime every", applies: "new_sessions", defaultValue: 8000,
    help: "Time between chimes.",
    type: { kind: "number", min: 2000, max: 120000, step: 1000, unit: "ms" }
  },
  {
    key: "tools.profile", group: "agent", label: "Tools the agent sees", applies: "new_sessions", defaultValue: "desktop",
    help: "Desktop: the short numbered set (see, click, type...). Full: every tool. Hidden tools stay callable.",
    type: { kind: "choice", options: [{ value: "desktop", label: "Desktop set" }, { value: "full", label: "Every tool" }] }
  },
  {
    key: "output.verbosity", group: "agent", label: "Result detail", applies: "new_sessions", defaultValue: "lean",
    help: "Lean results cost the agent fewer tokens.",
    type: { kind: "choice", options: [{ value: "lean", label: "Lean" }, { value: "full", label: "Full" }] }
  },
  {
    key: "replay.onTaskFinish", group: "agent", label: "Save a replay when a task finishes", applies: "new_sessions", defaultValue: false,
    help: "A summary page of the session (no screenshots, no typed text).",
    type: { kind: "toggle" }
  },
  {
    key: "screenshots.retentionDays", group: "agent", label: "Keep screenshots (days)", applies: "new_sessions", defaultValue: 7,
    help: "Captures Osseo named itself are deleted after this many days; 0 keeps them. Files you or the agent named are never deleted.",
    type: { kind: "number", min: 0, max: 3650 }
  },
  {
    key: "autoInstallDependencies", group: "agent", label: "Offer to install missing packages", applies: "new_sessions", defaultValue: true,
    help: "On first start, ask once (with a password prompt) to install desktop packages Osseo needs.",
    type: { kind: "toggle" }
  },
  {
    key: "blockedApps", group: "safety", label: "Apps agents must never touch", applies: "new_sessions", defaultValue: [],
    help: "App names separated by commas. Password managers are always blocked.",
    type: { kind: "list", placeholder: "e.g. Signal, KeePassXC" }
  },
  {
    key: "notifications.pushUrl", group: "approvals", label: "Notify an address when waiting", applies: "new_sessions", defaultValue: "",
    help: "A web address of your own (for example an ntfy topic) that gets a short notice when an approval is waiting.",
    type: { kind: "text", placeholder: "https://…" }
  },
  {
    key: "overlay.theme", group: "screen", label: "Colours", applies: "new_sessions", defaultValue: "system",
    help: "Light or dark cards, or follow the system.",
    type: { kind: "choice", options: [{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }] }
  },
  {
    key: "overlay.density", group: "screen", label: "Card size", applies: "new_sessions", defaultValue: "normal",
    help: "Compact cards take less room.",
    type: { kind: "choice", options: [{ value: "normal", label: "Normal" }, { value: "compact", label: "Compact" }] }
  },
  {
    key: "overlay.multiMonitor", group: "screen", label: "Screens that show it", applies: "new_sessions", defaultValue: "primary",
    help: "Only the main screen, or every screen.",
    type: { kind: "choice", options: [{ value: "primary", label: "Main screen" }, { value: "all", label: "All screens" }] }
  },
  {
    key: "overlay.timeline", group: "screen", label: "History in the side panel", applies: "new_sessions", defaultValue: true,
    help: "The newest-first list of what the agent did.",
    type: { kind: "toggle" }
  },
  {
    key: "overlay.persistent", group: "screen", label: "Cards stay until dismissed", applies: "new_sessions", defaultValue: true,
    help: "Off: finished cards go away by themselves.",
    type: { kind: "toggle" }
  },
  {
    key: "overlay.windows", group: "screen", label: "Cards on Windows", applies: "new_sessions", defaultValue: false,
    help: "Windows only: show the cards and their Pause and Stop buttons.",
    type: { kind: "toggle" }
  },
  {
    key: "speech.enabled", group: "agent", label: "Speech", applies: "new_sessions", defaultValue: true,
    help: "Let agents speak short messages when a speech engine is installed.",
    type: { kind: "toggle" }
  }
];

export function findSetting(key: string): SettingSpec | undefined {
  return SETTINGS.find((setting) => setting.key === key);
}

/** The value is one this setting accepts (the config loader checks again before anything is written). */
export function acceptsValue(setting: SettingSpec, value: unknown): boolean {
  const type = setting.type;
  if (type.kind === "toggle") return typeof value === "boolean";
  if (type.kind === "text") return typeof value === "string" && value.length > 0 && value.length <= 500;
  if (type.kind === "list") return Array.isArray(value) && value.length <= 100 && value.every((item) => typeof item === "string" && item.trim().length >= 2 && item.length <= 80);
  if (type.kind === "number") return typeof value === "number" && Number.isInteger(value) && value >= type.min && value <= type.max;
  return type.options.some((option) => option.value === value);
}

export function readPath(object: Record<string, unknown>, key: string): unknown {
  let current: unknown = object;
  for (const part of key.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** A copy with `key` set to `value`, or removed (back to the default) when value is undefined. */
export function withPath(object: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  const parts = key.split(".");
  const copy: Record<string, unknown> = { ...object };
  let target = copy;
  for (const part of parts.slice(0, -1)) {
    const next = target[part];
    target[part] = next !== null && typeof next === "object" && !Array.isArray(next) ? { ...(next as Record<string, unknown>) } : {};
    target = target[part] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1]!;
  if (value === undefined) delete target[last];
  else target[last] = value;
  // Drop groups left empty by a reset.
  if (value === undefined && parts.length > 1) {
    const parent = readPath(copy, parts.slice(0, -1).join("."));
    if (parent !== null && typeof parent === "object" && Object.keys(parent).length === 0) {
      return withPath(copy, parts.slice(0, -1).join("."), undefined);
    }
  }
  return copy;
}
