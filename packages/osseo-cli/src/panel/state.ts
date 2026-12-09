import { mkdtemp, readdir, readFile, rename, rm, writeFile, chmod, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  OSSEO_VERSION,
  acceptConfirmation,
  addRule,
  clearPause,
  clearSessionFlag,
  clearStop,
  isValidConfirmationTokenId,
  laneParent,
  listConfirmations,
  listSessionRecords,
  loadOsseoConfig,
  loadPolicy,
  parsePolicy,
  policyFilePath,
  readFailures,
  readRunState,
  readSessionRunState,
  rejectConfirmation,
  removeRule,
  requestPause,
  requestSessionFlag,
  requestSessionPlacement,
  requestStop,
  stripBom,
  summarizeFailures,
  POLICY_ACTIONS,
  POLICY_DECISIONS,
  type NewPolicyRule,
  type PolicyAction, endHandoff, endTakeover, readHandoff } from "@osseo/core";
import { SETTINGS, acceptsValue, findSetting, readPath, withPath } from "./settings.js";

/*
 * What the control panel reads and changes. Everything goes through the same core functions as the CLI
 * (`osseo agent`, `osseo confirm`, `osseo policy`, `osseo placement`), so the panel adds no new way around a rule.
 */

export interface PanelPaths {
  agentHome: string;
  /** The config file Osseo reads (osseo config path). */
  configFile: string;
  /** The failure log (beside the audit log, wherever OSSEO_LOG_FILE or the config's logFile puts it). */
  failureLog: string;
}

type Json = Record<string, unknown>;

async function readConfigFile(file: string): Promise<Json> {
  try { return JSON.parse(stripBom(await readFile(file, "utf8"))) as Json; } catch { return {}; }
}

async function writeConfigAtomic(file: string, value: Json): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.panel-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temporary, 0o600).catch(() => undefined);
  await rename(temporary, file);
}

/** Proves a candidate config loads before it replaces the real file. */
async function validateConfig(candidate: Json): Promise<string | undefined> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "osseo-panel-"));
  try {
    const file = path.join(directory, "config.json");
    await writeFile(file, JSON.stringify(candidate), { mode: 0o600 });
    await loadOsseoConfig({ env: { ...process.env, OSSEO_CONFIG: file, OSSEO_HOME: directory } });
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message.slice(0, 300) : "config_invalid";
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface TileRecord { sessionId?: string; display?: string; activity?: { label?: string; outcome?: string; at?: string }; windowTitle?: string; client?: string }

async function readTiles(agentHome: string): Promise<TileRecord[]> {
  const directory = path.join(agentHome, "run", "background-displays");
  let names: string[];
  try { names = await readdir(directory); } catch { return []; }
  const tiles = await Promise.all(names.filter((name) => name.endsWith(".json")).map(async (name) => {
    try { return JSON.parse(await readFile(path.join(directory, name), "utf8")) as TileRecord; } catch { return undefined; }
  }));
  // Only live sessions are listed (listSessionRecords), so a tile is used only through its session.
  return tiles.filter((tile): tile is TileRecord => tile !== undefined && typeof tile.sessionId === "string" && typeof tile.display === "string");
}

const text = (value: unknown, max = 160): string | undefined => typeof value === "string" ? value.slice(0, max) : undefined;

export async function readPanelState(paths: PanelPaths): Promise<Json> {
  const { agentHome } = paths;
  const [runState, sessions, tiles, confirmations, file, policy, failures, handoff] = await Promise.all([
    readRunState(agentHome),
    listSessionRecords(agentHome),
    readTiles(agentHome),
    listConfirmations(agentHome).catch(() => []),
    readConfigFile(paths.configFile),
    loadPolicy(agentHome).catch((error: unknown) => ({ exists: true, path: policyFilePath(agentHome), rules: [], error: { message: error instanceof Error ? error.message : "unreadable", line: 0 } })),
    readFailures(paths.failureLog, { since: new Date(Date.now() - 7 * 86_400_000).toISOString() }).catch(() => []),
    readHandoff(agentHome)
  ]);
  const tileFor = (id: string): TileRecord | undefined => tiles.find((tile) => tile.sessionId === id);
  const agents = await Promise.all(sessions.map(async (session) => {
    const own = await readSessionRunState(agentHome, session.sessionId);
    const tile = tileFor(session.sessionId);
    const lanes = await Promise.all((session.lanes ?? []).map(async (lane) => {
      const laneId = `${session.sessionId}.lane${lane.lane}`;
      const laneTile = tileFor(laneId);
      const laneOwn = await readSessionRunState(agentHome, laneId);
      return { lane: lane.lane, display: lane.display, sessionId: laneId, paused: laneOwn.pause.requested, stopped: laneOwn.stop.requested, activity: laneTile?.activity ?? null, window: text(laneTile?.windowTitle, 120) ?? null };
    }));
    return {
      sessionId: session.sessionId,
      client: text(session.client, 60) ?? "Agent",
      placement: session.placement,
      display: session.display ?? null,
      startedAt: session.startedAt,
      lastTool: session.lastTool ?? null,
      lastAt: session.lastAt ?? null,
      paused: own.pause.requested,
      pauseReason: own.pause.reason ?? null,
      stopped: own.stop.requested,
      activity: tile?.activity ?? null,
      window: text(tile?.windowTitle, 120) ?? null,
      lanes
    };
  }));
  const settings = SETTINGS.map((setting) => {
    const value = readPath(file, setting.key);
    return { ...setting, value: value === undefined ? setting.defaultValue : value, isDefault: value === undefined };
  });
  const policyView = "rules" in policy
    ? { exists: policy.exists, rules: policy.rules.map((rule) => ({ line: rule.line, decision: rule.decision, action: rule.action, app: rule.app ?? null, site: rule.site ?? null, note: rule.note ?? null, managed: "managed" in rule && rule.managed === true })), managedPath: "managed" in policy ? policy.managed?.path ?? null : null, managedError: "managed" in policy && policy.managed?.error !== undefined ? text(policy.managed.error.message, 300) : null, error: policy.error === undefined ? null : { message: text(policy.error.message, 300), line: policy.error.line } }
    : { exists: false, rules: [], error: null };
  return {
    version: OSSEO_VERSION,
    now: new Date().toISOString(),
    runState: {
      stopped: runState.stop.requested, stopReason: runState.stop.reason ?? null,
      paused: runState.pause.requested, pauseReason: runState.pause.reason ?? null,
      takeover: runState.takeover.requested,
      handoff: handoff.active ? { kind: handoff.kind ?? "other", message: text(handoff.message, 300) ?? null } : null
    },
    agents,
    confirmations: confirmations.filter((record) => record.status === "pending").map((record) => ({
      tokenId: record.tokenId, tool: record.tool, riskLevel: record.riskLevel, summary: text(record.summary, 300) ?? "", createdAt: record.createdAt, expiresAt: record.expiresAt
    })),
    settings,
    settingGroups: (await import("./settings.js")).SETTING_GROUPS,
    policy: { ...policyView, actions: POLICY_ACTIONS, decisions: POLICY_DECISIONS },
    failures: summarizeFailures(failures).slice(0, 6).map((group) => ({ tool: group.tool, errorCode: group.errorCode, count: group.count, lastSeen: group.lastSeen, sample: text(group.sampleMessage, 200) })),
    failureCount: failures.length
  };
}

export type ActionResult = { ok: true; message: string } | { ok: false; error: string };
const ok = (message: string): ActionResult => ({ ok: true, message });
const bad = (error: string): ActionResult => ({ ok: false, error });
const SESSION_ID = /^[A-Za-z0-9._:-]{1,160}$/;

export async function setSetting(paths: PanelPaths, key: unknown, value: unknown, reset: unknown): Promise<ActionResult> {
  if (typeof key !== "string") return bad("unknown_setting");
  const setting = findSetting(key);
  if (setting === undefined) return bad("unknown_setting");
  if (reset !== true && !acceptsValue(setting, value)) return bad("value_not_allowed");
  const current = await readConfigFile(paths.configFile);
  const next = withPath(current, key, reset === true ? undefined : value);
  if (next.schemaVersion === undefined) next.schemaVersion = 1;
  const problem = await validateConfig(next);
  if (problem !== undefined) return bad(`config_invalid: ${problem}`);
  await writeConfigAtomic(paths.configFile, next);
  return ok(reset === true ? `${setting.label}: back to the default. New agent sessions use it.` : `${setting.label}: saved. New agent sessions use it.`);
}

export async function agentAction(paths: PanelPaths, input: { action?: unknown; sessionId?: unknown }): Promise<ActionResult> {
  const { agentHome } = paths;
  const action = input.action;
  if (input.sessionId !== undefined) {
    if (typeof input.sessionId !== "string" || !SESSION_ID.test(input.sessionId)) return bad("bad_session_id");
    const session = input.sessionId;
    if (action === "pause") { await requestSessionFlag(agentHome, session, "pause", "Paused from the Osseo control panel"); return ok("Paused this agent."); }
    if (action === "stop") { await requestSessionFlag(agentHome, session, "stop", "Stopped from the Osseo control panel"); return ok("Stopped this agent. Its current step finishes first."); }
    if (action === "resume") {
      await clearSessionFlag(agentHome, session, "pause");
      await clearSessionFlag(agentHome, session, "stop");
      const parent = laneParent(session);
      const held = parent === undefined ? undefined : await readSessionRunState(agentHome, parent);
      return ok(held !== undefined && (held.pause.requested || held.stop.requested) ? "Resumed this lane; its agent is still paused or stopped." : "Resumed this agent.");
    }
    if (action === "foreground" || action === "background") {
      if (laneParent(session) !== undefined) return bad("lanes_follow_their_session");
      await requestSessionPlacement(agentHome, session, action);
      return ok(action === "background" ? "Moving this agent to the background. It continues there on a hidden desktop." : "Moving this agent to your screen. Its background desktop closes.");
    }
    return bad("unknown_action");
  }
  if (action === "pause") { await requestPause(agentHome, "Paused from the Osseo control panel"); return ok("Paused every agent."); }
  if (action === "stop") { await requestStop(agentHome, "Stopped from the Osseo control panel"); return ok("Stopped every agent."); }
  if (action === "end-takeover") {
    // The person says their own step (a login, a captcha) is finished: the same as `osseo agent resume --takeover`.
    await endHandoff(agentHome);
    await endTakeover(agentHome);
    return ok("Agents may act again.");
  }
  if (action === "resume") {
    const before = await readRunState(agentHome);
    if (before.pause.requested) await clearPause(agentHome);
    if (before.stop.requested) await clearStop(agentHome);
    return ok(before.takeover.requested ? "Resumed. You still have control: press I'm done when your step is finished." : "Resumed every agent.");
  }
  return bad("unknown_action");
}

export async function confirmationAction(paths: PanelPaths, input: { tokenId?: unknown; decision?: unknown }): Promise<ActionResult> {
  if (typeof input.tokenId !== "string" || !isValidConfirmationTokenId(input.tokenId)) return bad("bad_token_id");
  try {
    if (input.decision === "approve") { await acceptConfirmation(paths.agentHome, input.tokenId); return ok("Approved once. The agent continues when it repeats the call."); }
    if (input.decision === "deny") { await rejectConfirmation(paths.agentHome, input.tokenId); return ok("Denied."); }
  } catch (error) {
    return bad(error instanceof Error ? error.message.slice(0, 200) : "confirmation_failed");
  }
  return bad("unknown_decision");
}

export async function policyAction(paths: PanelPaths, input: { op?: unknown; line?: unknown; action?: unknown; decision?: unknown; app?: unknown; site?: unknown; note?: unknown }): Promise<ActionResult> {
  const { agentHome } = paths;
  try {
    if (input.op === "remove") {
      if (typeof input.line !== "number" || !Number.isInteger(input.line)) return bad("bad_line");
      const rules = parsePolicy(await readFile(policyFilePath(agentHome), "utf8"));
      const index = rules.findIndex((rule) => rule.line === input.line);
      if (index < 0) return bad("rule_not_found");
      await removeRule(agentHome, index + 1);
      return ok("Rule removed.");
    }
    if (input.op === "add") {
      if (typeof input.action !== "string" || !(POLICY_ACTIONS as readonly string[]).includes(input.action)) return bad("bad_action");
      if (typeof input.decision !== "string" || !(POLICY_DECISIONS as readonly string[]).includes(input.decision)) return bad("bad_decision");
      const field = (value: unknown, max: number): string | undefined => typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : undefined;
      const app = field(input.app, 80); const site = field(input.site, 200); const note = field(input.note, 200);
      const rule: NewPolicyRule = { action: input.action as PolicyAction, decision: input.decision as NewPolicyRule["decision"], ...(app === undefined ? {} : { app }), ...(site === undefined ? {} : { site }), ...(note === undefined ? {} : { note }) };
      const written = await addRule(agentHome, rule);
      return ok(`Rule ${written.index} added.`);
    }
  } catch (error) {
    return bad(error instanceof Error ? error.message.slice(0, 300) : "policy_failed");
  }
  return bad("unknown_op");
}
