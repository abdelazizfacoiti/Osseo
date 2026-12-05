import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseSince } from "./failures-cli.js";

/*
 * `osseo audit summary|export`: what agents did on this machine, from the redacted audit log, for a person or a
 * company's own records. It only reads the log; it never changes or deletes it.
 */

type Output = { ok: boolean; command: string; data?: unknown; error?: string };
type Entry = Record<string, unknown>;

export const AUDIT_USAGE = "usage: osseo audit [summary] [--since 7d|<iso>] [--until <iso>] [--tool <name>] | export --out <file> [--format csv|jsonl] [--since ...] [--until ...] [--tool <name>]";

export const AUDIT_COLUMNS = ["timestamp", "sessionId", "tool", "riskLevel", "ok", "preview", "approvalStatus", "confirmationStatus", "policySource", "policyNote", "inputSummary", "outputSummary", "durationMs"] as const;

export function auditLogFile(agentHome: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.OSSEO_LOG_FILE ?? path.join(agentHome, "logs", "osseo.jsonl");
}

/** A spreadsheet runs a cell that starts with = + - @ as a formula; page and window text can end up in a summary. */
export function csvCell(value: unknown): string {
  if (value === undefined || value === null) return "";
  let text = typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, "\"\"")}"` : text;
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  const value = index < 0 ? undefined : args[index + 1];
  return value === undefined || value.startsWith("--") ? undefined : value;
}

async function readAudit(file: string, keep: (entry: Entry) => boolean): Promise<{ entries: Entry[]; unreadable: number }> {
  const entries: Entry[] = [];
  let unreadable = 0;
  try {
    for await (const line of createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity })) {
      if (line.trim() === "") continue;
      try {
        const entry = JSON.parse(line) as Entry;
        if (keep(entry)) entries.push(entry);
      } catch { unreadable += 1; }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { entries, unreadable };
}

export async function auditCommand(args: string[], agentHome: string, env: NodeJS.ProcessEnv = process.env): Promise<Output> {
  const first = args[0];
  const sub = first === undefined || first.startsWith("--") ? "summary" : first;
  if (sub !== "summary" && sub !== "export") return { ok: false, command: "audit", error: AUDIT_USAGE };
  const command = `audit ${sub}`;
  const since = parseSince(option(args, "since"));
  const until = parseSince(option(args, "until"));
  if (since === "invalid" || until === "invalid") return { ok: false, command, error: "invalid_time: use 7d, 12h, 30m or an ISO timestamp" };
  const tool = option(args, "tool");
  const format = option(args, "format") ?? "csv";
  if (format !== "csv" && format !== "jsonl") return { ok: false, command, error: "invalid_format: csv or jsonl" };
  const out = option(args, "out");
  if (sub === "export" && out === undefined) return { ok: false, command, error: AUDIT_USAGE };

  const { entries, unreadable } = await readAudit(auditLogFile(agentHome, env), (entry) => {
    const at = String(entry.timestamp ?? "");
    return (since === undefined || at >= since) && (until === undefined || at <= until) && (tool === undefined || entry.tool === tool);
  });
  const skipped = unreadable === 0 ? "" : ` ${unreadable} line(s) could not be read and are not included.`;

  if (sub === "export") {
    const target = path.resolve(out!);
    const text = format === "jsonl"
      ? entries.map((entry) => `${JSON.stringify(entry)}\n`).join("")
      : [AUDIT_COLUMNS.join(","), ...entries.map((entry) => AUDIT_COLUMNS.map((column) => csvCell(entry[column])).join(","))].map((row) => `${row}\r\n`).join("");
    try {
      await writeFile(target, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { ok: false, command, error: code === "EEXIST" ? `file_exists: ${target} is already there; choose another name` : `write_failed: ${code ?? "unknown"}` };
    }
    return { ok: true, command, data: `Wrote ${entries.length} action(s) to ${target}.${skipped}` };
  }

  if (entries.length === 0) return { ok: true, command, data: `No actions recorded.${skipped}` };
  const count = (pick: (entry: Entry) => boolean): number => entries.filter(pick).length;
  const sessions = new Set(entries.map((entry) => entry.sessionId)).size;
  const tools = new Map<string, number>();
  for (const entry of entries) tools.set(String(entry.tool), (tools.get(String(entry.tool)) ?? 0) + 1);
  const top = [...tools].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const data = {
    from: entries[0]!.timestamp,
    to: entries[entries.length - 1]!.timestamp,
    actions: entries.length,
    sessions,
    failed: count((entry) => entry.ok === false),
    approvedByPerson: count((entry) => entry.confirmationStatus === "tokenAccepted"),
    decidedByYourRules: count((entry) => String(entry.policySource ?? "").startsWith("policy_rule:")),
    decidedByAdministrator: count((entry) => String(entry.policySource ?? "").startsWith("managed_rule:"))
  };
  if (args.includes("--json")) return { ok: true, command, data: { ...data, topTools: Object.fromEntries(top) } };
  const text = [
    `${data.actions} action(s) in ${data.sessions} session(s), ${String(data.from)} to ${String(data.to)}.`,
    `Failed: ${data.failed}. Approved by a person: ${data.approvedByPerson}. Decided by your rules: ${data.decidedByYourRules}; by the administrator's: ${data.decidedByAdministrator}.`,
    "Most used:",
    ...top.map(([name, uses]) => `${String(uses).padStart(6)}x  ${name}`),
    `Full records: osseo audit export --out actions.csv${skipped}`
  ].join("\n");
  return { ok: true, command, data: text };
}
