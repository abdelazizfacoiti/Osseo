import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** Pauses the action card can clear with Resume. Guards append a human-readable reason after a colon. */
export const ACTION_CARD_PAUSE_PREFIX = "agent_action_card_pause";

export type RunFlagName = "stop" | "takeover" | "pause";

export interface RunFlagState {
  requested: boolean;
  reason?: string;
  at?: string;
}

export interface RunStateSnapshot {
  stop: RunFlagState;
  takeover: RunFlagState;
  pause: RunFlagState;
}

const FLAG_FILES: Record<RunFlagName, string> = {
  stop: "stop.requested",
  takeover: "takeover.active",
  pause: "pause.requested"
};

function flagPath(osseoDir: string, name: RunFlagName): string {
  return path.join(osseoDir, "run", FLAG_FILES[name]);
}

async function readFlag(osseoDir: string, name: RunFlagName): Promise<RunFlagState> {
  const file = flagPath(osseoDir, name);
  try {
    const raw = await readFile(file, "utf8");
    const value = JSON.parse(raw) as { reason?: unknown; at?: unknown };
    return {
      requested: true,
      ...(typeof value.reason === "string" ? { reason: value.reason.slice(0, 500) } : {}),
      ...(typeof value.at === "string" ? { at: value.at } : {})
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { requested: false };
    return { requested: true, reason: "run_flag_unreadable" };
  }
}

/**
 * The run state that holds for one session: the shared flags, plus that session's own pause and stop (set from the
 * agents window for one agent, or `osseo agent pause|stop --session <id>`). A shared flag wins over a session flag.
 */
export async function readRunState(osseoDir: string, sessionId?: string): Promise<RunStateSnapshot> {
  const [stop, takeover, pause, own] = await Promise.all([
    readFlag(osseoDir, "stop"),
    readFlag(osseoDir, "takeover"),
    readFlag(osseoDir, "pause"),
    sessionId === undefined ? Promise.resolve(undefined) : readSessionRunState(osseoDir, sessionId)
  ]);
  if (own === undefined) return { stop, takeover, pause };
  // A lane (one more display of the same session) also halts when its session is paused or stopped.
  const parent = sessionId === undefined ? undefined : laneParent(sessionId);
  const theirs = parent === undefined ? undefined : await readSessionRunState(osseoDir, parent);
  const sessionStop = theirs?.stop.requested === true ? theirs.stop : own.stop;
  const sessionPause = theirs?.pause.requested === true ? theirs.pause : own.pause;
  return { stop: stop.requested ? stop : sessionStop, takeover, pause: pause.requested ? pause : sessionPause };
}

/** Lanes are extra background displays of one session; their id is `<session>.lane<n>`. */
export function laneSessionId(sessionId: string, lane: number): string {
  return `${sessionId}.lane${lane}`;
}

/** The session a lane belongs to, or undefined for a plain session id. */
export function laneParent(sessionId: string): string | undefined {
  const match = /^(.+)\.lane(\d+)$/.exec(sessionId);
  return match?.[1];
}

export type SessionFlagName = "stop" | "pause";

/** run/sessions/<session>/: the flags that hold for one session only. */
export function sessionRunDirectory(osseoDir: string, sessionId: string): string {
  return path.join(osseoDir, "run", "sessions", sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "session");
}

async function readFlagFile(file: string): Promise<RunFlagState> {
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as { reason?: unknown; at?: unknown };
    return { requested: true, ...(typeof value.reason === "string" ? { reason: value.reason.slice(0, 500) } : {}), ...(typeof value.at === "string" ? { at: value.at } : {}) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { requested: false };
    return { requested: true, reason: "run_flag_unreadable" };
  }
}

export async function readSessionRunState(osseoDir: string, sessionId: string): Promise<{ stop: RunFlagState; pause: RunFlagState }> {
  const directory = sessionRunDirectory(osseoDir, sessionId);
  const [stop, pause] = await Promise.all([readFlagFile(path.join(directory, FLAG_FILES.stop)), readFlagFile(path.join(directory, FLAG_FILES.pause))]);
  return { stop, pause };
}

export async function requestSessionFlag(osseoDir: string, sessionId: string, name: SessionFlagName, reason: string): Promise<RunFlagState> {
  const directory = sessionRunDirectory(osseoDir, sessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(path.dirname(directory), 0o700).catch(() => undefined);
  const record = { requested: true, reason: reason.slice(0, 500), at: new Date().toISOString() };
  const target = path.join(directory, FLAG_FILES[name]);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, target);
  return { requested: true, reason: record.reason, at: record.at };
}

export async function clearSessionFlag(osseoDir: string, sessionId: string, name: SessionFlagName): Promise<void> {
  await rm(path.join(sessionRunDirectory(osseoDir, sessionId), FLAG_FILES[name]), { force: true });
}

/** A session that ends takes its own flags with it. */
export async function removeSessionRunState(osseoDir: string, sessionId: string): Promise<void> {
  await rm(sessionRunDirectory(osseoDir, sessionId), { recursive: true, force: true });
}

async function writeFlag(osseoDir: string, name: RunFlagName, reason: string): Promise<RunFlagState> {
  const directory = path.dirname(flagPath(osseoDir, name));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const record = { requested: true, reason: reason.slice(0, 500), at: new Date().toISOString() };
  const target = flagPath(osseoDir, name);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, target);
  await chmod(target, 0o600);
  return { requested: true, reason: record.reason, at: record.at };
}

async function clearFlag(osseoDir: string, name: RunFlagName): Promise<void> {
  await rm(flagPath(osseoDir, name), { force: true });
}

export function requestStop(osseoDir: string, reason = "operator_stop"): Promise<RunFlagState> {
  return writeFlag(osseoDir, "stop", reason);
}

export function clearStop(osseoDir: string): Promise<void> {
  return clearFlag(osseoDir, "stop");
}

export function beginTakeover(osseoDir: string, reason = "operator_takeover"): Promise<RunFlagState> {
  return writeFlag(osseoDir, "takeover", reason);
}

export function endTakeover(osseoDir: string): Promise<void> {
  return clearFlag(osseoDir, "takeover");
}

export function requestPause(osseoDir: string, reason = "operator_pause"): Promise<RunFlagState> {
  return writeFlag(osseoDir, "pause", reason);
}

export function clearPause(osseoDir: string): Promise<void> {
  return clearFlag(osseoDir, "pause");
}

export const HANDOFF_KINDS = ["login", "mfa", "captcha", "payment", "other"] as const;
export type HandoffKind = (typeof HANDOFF_KINDS)[number];
const HANDOFF_REASON_PREFIX = "handoff:";

export interface HandoffState {
  active: boolean;
  kind?: HandoffKind;
  message?: string;
  at?: string;
}

function handoffPath(osseoDir: string): string {
  return path.join(osseoDir, "run", "handoff.active");
}

/** Reads the active "your turn" handoff, if any. Unreadable records count as active with no detail. */
export async function readHandoff(osseoDir: string): Promise<HandoffState> {
  try {
    const value = JSON.parse(await readFile(handoffPath(osseoDir), "utf8")) as { kind?: unknown; message?: unknown; at?: unknown };
    return {
      active: true,
      kind: HANDOFF_KINDS.find((kind) => kind === value.kind) ?? "other",
      ...(typeof value.message === "string" ? { message: value.message.slice(0, 300) } : {}),
      ...(typeof value.at === "string" ? { at: value.at } : {})
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { active: false } : { active: true, kind: "other" };
  }
}

/**
 * Asks the human to do a step the agent must not (login, MFA, CAPTCHA, payment).
 * It raises the takeover flag, so state-changing tools halt, and records the
 * handoff so screen-reading tools are refused until the human continues.
 */
export async function beginHandoff(osseoDir: string, input: { kind: HandoffKind; message: string }): Promise<HandoffState> {
  const directory = path.dirname(handoffPath(osseoDir));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const record = { kind: input.kind, message: input.message.slice(0, 300), at: new Date().toISOString() };
  const target = handoffPath(osseoDir);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, target);
  await chmod(target, 0o600);
  await beginTakeover(osseoDir, `${HANDOFF_REASON_PREFIX}${input.kind}`);
  return { active: true, ...record };
}

/** Ends a handoff. A takeover the operator started separately is left alone. */
export async function endHandoff(osseoDir: string): Promise<void> {
  const takeover = await readFlag(osseoDir, "takeover");
  if (takeover.reason?.startsWith(HANDOFF_REASON_PREFIX) === true) await endTakeover(osseoDir);
  await rm(handoffPath(osseoDir), { force: true });
}

export function evaluateRunStateGate(state: RunStateSnapshot): {
  allowed: boolean;
  code?: "emergency_stop_requested" | "human_takeover_active" | "pause_requested";
  reason?: string;
} {
  if (state.stop.requested) {
    return {
      allowed: false,
      code: "emergency_stop_requested",
      reason: state.stop.reason ?? "An operator stop is active; state-changing tools are halted."
    };
  }

  if (state.takeover.requested) {
    return {
      allowed: false,
      code: "human_takeover_active",
      reason: state.takeover.reason ?? "A human operator has taken control; state-changing tools are halted."
    };
  }

  if (state.pause.requested) {
    return {
      allowed: false,
      code: "pause_requested",
      reason: state.pause.reason ?? "The operator paused Osseo; state-changing tools are held until resume."
    };
  }

  return { allowed: true };
}

/**
 * One running session, as the control panel lists it (`run/sessions/<id>/session.json`). Written by the session's
 * server; removed with the session's run state when it ends. Public fields only: no window titles, no input.
 */
export interface SessionRecord {
  sessionId: string;
  pid: number;
  client?: string;
  placement: "foreground" | "background";
  display?: string;
  lanes?: Array<{ lane: number; display: string }>;
  startedAt: string;
  updatedAt: string;
  lastTool?: string;
  lastAt?: string;
}

export async function writeSessionRecord(osseoDir: string, record: SessionRecord): Promise<void> {
  const directory = sessionRunDirectory(osseoDir, record.sessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, "session.json");
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, target);
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Sessions whose server process is still alive, newest first. */
export async function listSessionRecords(osseoDir: string): Promise<SessionRecord[]> {
  const root = path.join(osseoDir, "run", "sessions");
  let names: string[];
  try { names = await readdir(root); } catch { return []; }
  const records = await Promise.all(names.map(async (name) => {
    try {
      const value = JSON.parse(await readFile(path.join(root, name, "session.json"), "utf8")) as SessionRecord;
      return typeof value.sessionId === "string" && typeof value.pid === "number" && processAlive(value.pid) ? value : undefined;
    } catch { return undefined; }
  }));
  return records.filter((record): record is SessionRecord => record !== undefined).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** The person asked (from the control panel) to move a running session; it applies at that session's next call. */
export async function requestSessionPlacement(osseoDir: string, sessionId: string, placement: "foreground" | "background"): Promise<void> {
  const directory = sessionRunDirectory(osseoDir, sessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, "placement.request");
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ placement, at: new Date().toISOString() })}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, target);
}

/** Takes (reads and removes) a pending placement request for a session. */
export async function takeSessionPlacementRequest(osseoDir: string, sessionId: string): Promise<"foreground" | "background" | undefined> {
  const target = path.join(sessionRunDirectory(osseoDir, sessionId), "placement.request");
  let text: string;
  try { text = await readFile(target, "utf8"); } catch { return undefined; }
  await rm(target, { force: true });
  try {
    const value = JSON.parse(text) as { placement?: unknown };
    return value.placement === "foreground" || value.placement === "background" ? value.placement : undefined;
  } catch { return undefined; }
}
