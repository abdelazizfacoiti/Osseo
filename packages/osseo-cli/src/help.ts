/*
 * Usage text for the operator CLI. Kept apart from index.ts so it can be tested
 * without running the dispatcher. Help never runs a command and never touches
 * the runtime directory, so `osseo <anything> --help` is always safe.
 */

export const TOP_USAGE = "osseo panel|version|doctor|setup|start|stop|status|task|confirmations|confirm|deny|agent|attention|workflow|schedule|memory|policy|replay|viewer|tray|portal|journal|audit|failures|host|shortcut|selftest|capabilities|permissions|sessions|overlay|integrations|placement|config|update|uninstall|help";

/** What a person sees first: the commands they are likely to want, by what they are for. */
export const TOP_HELP = `usage: ${TOP_USAGE}

Start here
  setup guide      first run: check this computer, test it, connect your agents
  doctor           is everything working?
  panel            control panel in your browser: agents, approvals, settings, rules
  integrations     connect an agent client: integrations <client> add --apply

While an agent works
  agent pause | stop | resume
  confirmations    what is waiting for you; then confirm <id> or deny <id>
  placement        your screen (foreground) or hidden (background)
  viewer start     watch background agents

Rules and records
  policy           what needs your approval, and what is never allowed
  audit            what agents did; export it as CSV
  replay           one session as a page
  failures         what went wrong, grouped

Details of one command: osseo help <command>`;

export const COMMAND_USAGE: Record<string, string> = {
  version: "osseo version",
  doctor: "osseo doctor [--json]",
  setup: "osseo setup [--resume] | setup deps [--apply] | setup guide. guide is the first-run path: it checks the desktop packages, runs the self-test, finds your agent clients and prints the exact command to register each, then one safe first prompt. It installs nothing and edits no client config.",
  start: "osseo start",
  stop: "osseo stop",
  status: "osseo status",
  task: "osseo task list | status <id> | watch <id> [--follow] [--notify] [--overlay] | approve <id> [--max-risk low|medium] | pause <id> | resume <id> | export <id> [--format md|html]",
  confirmations: "osseo confirmations [list]",
  confirm: "osseo confirm <tokenId> [--always]\n  --always also writes one rule to policy.toml so this kind of action in this app needs no prompt next time.",
  deny: "osseo deny <tokenId>",
  agent: "osseo agent status | pause [--reason text] | stop [--reason text] | takeover-begin [--reason text] | resume [--stop] [--takeover] [--pause]\n  resume with no flag clears a pause, and names any stop or takeover still active with its exact command.\n  --session <id> acts on one agent only (pause, stop, resume, status): the agents window's per-agent buttons use it.",
  attention: "osseo attention request --source <client> --reason <permission|confirmation|idle|done> | clear [--restore] | status",
  workflow: "osseo workflow list | show <name> | run <name> [--param k=v] [--unattended] | delete <name>",
  schedule: "osseo schedule list | add <workflow> (--daily HH:MM | --weekdays HH:MM | --every 30m) [--param k=v] [--apply] | remove <workflow> [--apply]",
  memory: "osseo memory list | delete <id> | clear [--yes]",
  selftest: "osseo selftest [--json] [--viewer]. Prove this install works: start the built server, fill a local form in headless Chrome with see, type and click, check the values. A few seconds; no window opens. --viewer runs the check on a background desktop that the viewer shows on your screen, and checks that Send asks first. It needs DISPLAY, Xephyr and Chrome.",
  shortcut: "osseo shortcut status | install [--binding <accelerator>] [--apply] | remove [--apply]. Stop keyboard shortcut that runs agent stop: GNOME (default Ctrl+Shift+Alt+Esc) or Windows (default Ctrl+Alt+Shift+X); preview unless --apply.",
  host: "osseo host status | start | stop | restart. The per-user host that MCP clients use when OSSEO_HOST=1. status shows pid, socket and connected sessions; start launches it detached and refuses if one is running; stop asks it to exit through its socket.",
  journal: "osseo journal show [--session <id>] | save <name> [--session <id>] [--last <n>] [--description <text>] [--apply]. Saves the steps the agent took through numbered actions as a workflow; typed text becomes parameters, never values. Run it with osseo workflow run <name> --param text_1=...",
  audit: "osseo audit [summary] [--since 7d] [--tool <name>] [--json] | export --out <file> [--format csv|jsonl] [--since 7d] [--until <iso>] [--tool <name>]. What agents did on this machine, from the redacted audit log: counts, or every action as CSV or JSON lines. Read-only; an existing file is never overwritten.",
  failures: "osseo failures [summary] [--since 7d] [--tool <name>] | show [--last <n>] [--since 7d] [--tool <name>] [--json] | clear [--apply]. The development failure log: every unexpected tool failure from every session (tool, error code, redacted message, redacted input summary, build). summary groups by reason, most frequent first. File: logs/failures.jsonl, rotated at 5 MB.",
  viewer: "osseo viewer start [--display :N] | stop | status. Opens a small live view of the background display with Pause, Resume and Stop.",
  portal: "osseo portal check [--start]. Checks the desktop portal that Osseo uses on Wayland for input and screenshots (OSSEO_WAYLAND_PORTAL=1). Without --start it creates and closes one portal session and shows no dialog. With --start it asks the person once through the portal's own dialog, then reports the granted screen and closes.",
  tray: "osseo tray start | stop | status. Shows an Osseo icon in the system tray with the agent's state and a menu: Stop, Pause, Resume and Open viewer. Menu actions need a real pointer press (Resume also needs physical hardware). GNOME needs the AppIndicator extension.",
  replay: "osseo replay build [--session <id> | --task <id> | --last] [--out <file>] | list | open <id> | delete <id> [--apply]",
  policy: "osseo policy list [--json] | add --action <a> --decision <allow|ask|never> [--app <name>] [--site <host>] [--note <text>] [--apply] | remove <line> [--apply]",
  capabilities: "osseo capabilities [--markdown]",
  permissions: "osseo permissions",
  sessions: "osseo sessions",
  overlay: "osseo overlay status | hide [--orphans] | check-input",
  integrations: "osseo integrations <client> add|status|remove [--apply] [--allow-tools read|all]. For claude, --allow-tools adds Claude Code allow rules for Osseo tools (read: status, windows, see, wait; all: the whole server) so auto mode does not block them; Osseo still asks before sends, uploads, deletes and payments. remove also removes those rules.",
  panel: "osseo panel [open] | status | stop. Opens the Osseo control panel in your browser: every connected agent (pause, stop, move between your screen and the background, lanes), approvals waiting for you, all settings, policy rules, recent failures, and a Tools section for the other commands (check, connect apps, records, workflows, schedules, memory). Local only (127.0.0.1) and locked to your browser; agents cannot open or use it. It closes itself 30 minutes after its last use.",
  placement: "osseo placement [foreground|background]. Shows or sets where new agent sessions start: on your screen (foreground, the default) or on their own hidden display watched in the Osseo agents window (background). A running session keeps its own placement; ask the agent to work in the background or on your screen to move just that session.",
  config: "osseo config show | validate | path. path prints the file Osseo reads (~/.config/osseo/config.json, or ~/.osseo/config.json when that does not exist) and warns when the other file differs.",
  update: "osseo update --archive <file> [--sha256 <hex>] [--apply] | osseo update --rollback [--apply]",
  uninstall: "osseo uninstall [--yes] [--remove-data]",
  help: "osseo help [command]"
};

/** True when help was requested anywhere on the line, or the line starts with `help`. */
export function wantsHelp(argv: readonly string[]): boolean {
  return argv.some((item) => item === "--help" || item === "-h") || argv[0] === "help" || argv[argv.length - 1] === "help";
}

/** The usage line for an argv that asked for help: the named command, or the full list. */
export function helpFor(argv: readonly string[]): string {
  const command = argv.find((item) => !item.startsWith("-") && item !== "help");
  return command !== undefined && COMMAND_USAGE[command] !== undefined ? `usage: ${COMMAND_USAGE[command]}` : TOP_HELP;
}
