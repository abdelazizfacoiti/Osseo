import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { defaultOsseoHome, listMemory, listWorkflows } from "@osseo/core";
import { INTEGRATION_TARGETS } from "../integrations.js";

/*
 * Everything else a person can do with `osseo`, from the panel. This is a fixed list: the browser names an action
 * and its values, and the server builds the arguments. Each value must be one of the offered choices or match its
 * pattern, and none can start with "-", so a value can never become an option. The command itself is the CLI, so
 * the panel and the terminal cannot drift apart.
 */

export interface ActionField {
  name: string;
  label: string;
  /** Offered values. Without them the field is typed text. */
  options?: Array<{ value: string; label: string }>;
  pattern?: RegExp;
  optional?: boolean;
  /** One `name=value` per line. */
  lines?: boolean;
}

export interface PanelAction {
  id: string;
  group: string;
  label: string;
  help: string;
  fields?: ActionField[];
  /** Asked before it runs. */
  confirm?: string;
  args: (value: (name: string) => string, list: (name: string) => string[]) => string[];
}

const NAME = /^[A-Za-z0-9_][A-Za-z0-9 _.-]{0,80}$/;
const choice = (name: string, label: string, values: Array<string | [string, string]>): ActionField => ({ name, label, options: values.map((value) => typeof value === "string" ? { value, label: value } : { value: value[0], label: value[1] }) });
const PERIOD = choice("since", "Period", [["1d", "last day"], ["7d", "last 7 days"], ["30d", "last 30 days"], ["365d", "last year"]]);

export async function panelActions(agentHome: string, platform: NodeJS.Platform = process.platform): Promise<PanelAction[]> {
  const [workflows, lessons] = await Promise.all([listWorkflows(agentHome).catch(() => []), listMemory(agentHome).catch(() => [])]);
  const client = choice("client", "App", [...INTEGRATION_TARGETS]);
  const workflow = choice("name", "Workflow", workflows.map((entry) => entry.name));
  const lesson = choice("id", "Lesson", lessons.map((entry) => [entry.id, `${entry.topic}: ${entry.lesson}`.slice(0, 90)] as [string, string]));
  const act = (group: string, id: string, label: string, help: string, args: PanelAction["args"], extra: Pick<PanelAction, "fields" | "confirm"> = {}): PanelAction => ({ id, group, label, help, args, ...extra });
  const plain = (group: string, id: string, label: string, help: string, args: string[], confirm?: string): PanelAction => act(group, id, label, help, () => args, confirm === undefined ? {} : { confirm });

  const actions: PanelAction[] = [
    plain("Check", "doctor", "Health check", "Is everything installed and working?", ["doctor"]),
    plain("Check", "selftest", "Run the self-test", "Fills a local form in the agent's own hidden browser.", ["selftest"]),
    plain("Connect your apps", "connect-status", "Which apps are connected", "Claude Code, Codex, Cursor, Copilot, opencode.", ["integrations", "status"]),
    act("Connect your apps", "connect", "Connect an app", "Adds Osseo to that app's settings. Restart the app afterwards.", (v) => ["integrations", v("client"), "add", "--apply"], { fields: [client], confirm: "Add Osseo to this app's settings?" }),
    act("Connect your apps", "disconnect", "Disconnect an app", "Removes Osseo from that app's settings.", (v) => ["integrations", v("client"), "remove", "--apply"], { fields: [client], confirm: "Remove Osseo from this app's settings?" }),
    plain("Watch and control", "viewer-start", "Open the agents window", "Live view of background agents.", ["viewer", "start"]),
    plain("Watch and control", "viewer-stop", "Close the agents window", "Agents keep working.", ["viewer", "stop"]),
    plain("Watch and control", "tray-start", "Show the tray icon", "Stop, Pause and Resume from the system tray.", ["tray", "start"]),
    plain("Watch and control", "tray-stop", "Remove the tray icon", "", ["tray", "stop"]),
    plain("Watch and control", "shortcut-status", "Stop shortcut: status", "A keyboard shortcut that stops every agent.", ["shortcut", "status"]),
    plain("Watch and control", "shortcut-install", "Install the stop shortcut", "Adds the system keyboard shortcut.", ["shortcut", "install", "--apply"]),
    plain("Watch and control", "shortcut-remove", "Remove the stop shortcut", "", ["shortcut", "remove", "--apply"], "Remove the stop shortcut?"),
    plain("Watch and control", "overlay-hide", "Hide cards and side panel", "Clears what is on screen now.", ["overlay", "hide"]),
    plain("Watch and control", "host-status", "Background service: status", "The per-user service agents connect to.", ["host", "status"]),
    plain("Watch and control", "host-restart", "Restart the background service", "Needed after an update. Connected agents must reconnect.", ["host", "restart"], "Restart the service? Connected agents lose their session."),
    act("Records", "audit", "What agents did", "Counts from the audit log.", (v) => ["audit", "--since", v("since")], { fields: [PERIOD] }),
    plain("Records", "failures", "Failures, grouped", "Unexpected tool failures.", ["failures"]),
    plain("Records", "failures-clear", "Clear the failure log", "", ["failures", "clear", "--apply"], "Delete the failure log?"),
    plain("Records", "replay-build", "Build a replay of the last session", "One page, summaries only.", ["replay", "build", "--last"]),
    plain("Records", "replay-list", "List replays", "", ["replay", "list"]),
    act("Records", "replay-open", "Open a replay", "Use an id from the list.", (v) => ["replay", "open", v("id")], { fields: [{ name: "id", label: "Replay id", pattern: NAME }] }),
    plain("Records", "journal-show", "Steps the agent took", "From numbered actions.", ["journal", "show"]),
    act("Records", "journal-save", "Save those steps as a workflow", "Typed text becomes a value you give each run.", (v) => ["journal", "save", v("name"), "--apply"], { fields: [{ name: "name", label: "Name", pattern: NAME }] }),
    plain("Automations", "workflow-list", "List workflows", "", ["workflow", "list"]),
    act("Automations", "workflow-show", "Show a workflow", "Its steps and values.", (v) => ["workflow", "show", v("name")], { fields: [workflow] }),
    act("Automations", "workflow-run", "Run a workflow", "Acts on your computer. Steps that need approval still ask.", (v, list) => ["workflow", "run", v("name"), ...list("params").flatMap((entry) => ["--param", entry])], { fields: [workflow, { name: "params", label: "Values, one name=value per line", pattern: /^[A-Za-z_][A-Za-z0-9_]{0,40}=.{0,500}$/, optional: true, lines: true }], confirm: "Run this workflow now?" }),
    act("Automations", "workflow-delete", "Delete a workflow", "", (v) => ["workflow", "delete", v("name")], { fields: [workflow], confirm: "Delete this workflow?" }),
    plain("Automations", "schedule-list", "List schedules", "", ["schedule", "list"]),
    act("Automations", "schedule-add", "Schedule a workflow", "A scheduled run never approves anything.", (v) => ["schedule", "add", v("name"), `--${v("when")}`, v("time"), "--apply"], { fields: [workflow, choice("when", "How often", [["daily", "daily at"], ["weekdays", "weekdays at"], ["every", "every"]]), { name: "time", label: "HH:MM, or 30m", pattern: /^([01]?\d|2[0-3]):[0-5]\d$|^\d{1,4}[mh]$/ }], confirm: "Install this schedule?" }),
    act("Automations", "schedule-remove", "Remove a schedule", "", (v) => ["schedule", "remove", v("name"), "--apply"], { fields: [{ name: "name", label: "Workflow", pattern: NAME }], confirm: "Remove this schedule?" }),
    plain("Memory and tasks", "memory-list", "What agents remember", "Short lessons agents saved.", ["memory", "list"]),
    act("Memory and tasks", "memory-delete", "Forget one lesson", "", (v) => ["memory", "delete", v("id")], { fields: [lesson], confirm: "Forget this lesson?" }),
    plain("Memory and tasks", "memory-clear", "Forget everything", "", ["memory", "clear", "--yes"], "Erase every lesson?"),
    plain("Memory and tasks", "task-list", "List tasks", "", ["task", "list"]),
    plain("Version", "version", "Version", "", ["version"]),
    plain("Version", "rollback", "Go back to the previous version", "Undo the last update.", ["update", "--rollback", "--apply"], "Switch back to the previous version?")
  ];
  // The package check and the portal exist only on Linux.
  if (platform === "linux") actions.splice(2, 0, plain("Check", "deps", "Check desktop packages", "Shows what is missing; installing asks for your password in a terminal.", ["setup", "deps"]));
  return actions;
}

/** What the page needs: no functions or patterns. */
export function actionViews(actions: PanelAction[]): Array<Record<string, unknown>> {
  return actions.map(({ args: _args, fields, ...rest }) => ({ ...rest, fields: (fields ?? []).map((field) => ({ name: field.name, label: field.label, options: field.options ?? null, optional: field.optional === true, lines: field.lines === true })) }));
}

/** The CLI arguments for an action, or the reason its values are not accepted. */
export function buildArgs(action: PanelAction, values: unknown): { args: string[] } | { error: string } {
  const given = (values !== null && typeof values === "object" ? values : {}) as Record<string, unknown>;
  const accepted = new Map<string, string[]>();
  for (const field of action.fields ?? []) {
    const raw = typeof given[field.name] === "string" ? given[field.name] as string : "";
    const items = (field.lines === true ? raw.split(/\r?\n/) : [raw]).map((item) => item.trim()).filter((item) => item !== "");
    if (items.length === 0) {
      if (field.optional === true) continue;
      return { error: `${field.label}: choose a value first` };
    }
    for (const item of items) {
      const good = field.options !== undefined ? field.options.some((option) => option.value === item) : field.pattern?.test(item) === true;
      if (!good || item.startsWith("-") || items.length > 20) return { error: `${field.label}: that value is not accepted` };
    }
    accepted.set(field.name, items);
  }
  return { args: action.args((name) => accepted.get(name)?.[0] ?? "", (name) => accepted.get(name) ?? []) };
}

const MAX_OUTPUT = 40_000;

export type CliRunner = (args: string[]) => Promise<{ ok: boolean; output: string }>;

export function cliRunner(cliEntry: string, agentHome: string, configFile: string, timeoutMs = 5 * 60_000): CliRunner {
  return (args) => new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Left unset for the normal home: a schedule refuses to be installed with an overridden home.
    if (path.resolve(agentHome) === path.resolve(defaultOsseoHome(os.homedir()))) delete env.OSSEO_HOME;
    else Object.assign(env, { OSSEO_HOME: agentHome, OSSEO_CONFIG: configFile });
    const child = spawn(process.execPath, [cliEntry, ...args], { cwd: os.homedir(), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    let done = false;
    const collect = (chunk: Buffer): void => { if (output.length < MAX_OUTPUT) output += chunk.toString("utf8"); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // A window or icon the command started may keep the pipes open: do not wait for it.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ ok, output: output.slice(0, MAX_OUTPUT).trim() });
    };
    const timer = setTimeout(() => { child.kill(); output += "\n(stopped: it took too long)"; finish(false); }, timeoutMs);
    child.on("error", (error) => { output += error.message; finish(false); });
    child.on("close", (code) => finish(code === 0));
    child.on("exit", (code) => { setTimeout(() => finish(code === 0), 500); });
  });
}
