import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

/*
 * `osseo shortcut` on Windows: a Start menu shortcut with a hotkey that runs `osseo agent stop`. Explorer handles the
 * hotkey itself, so Stop works when the cards cannot be clicked and when the host is hung. It only writes
 * run/stop.requested, so it does not matter who presses it. Preview by default; --apply writes or removes the file.
 */

type Output = { ok: boolean; command: string; data?: unknown; error?: string };

export const WINDOWS_DEFAULT_BINDING = "Ctrl+Alt+Shift+X";
// Windows shortcut hotkeys are Ctrl and/or Shift and/or Alt with a letter, digit or function key.
const BINDING = /^(?=.*(Ctrl|Alt))(Ctrl\+)?(Alt\+)?(Shift\+)?([A-Z0-9]|F([1-9]|1[0-2]))$/;
const LINK_NAME = "Osseo stop.lnk";

// A constant script: every value arrives through the environment, so no path is ever parsed as PowerShell.
const CREATE = "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:OSSEO_LNK); $s.TargetPath = $env:OSSEO_NODE; $s.Arguments = $env:OSSEO_ARGS; $s.Hotkey = $env:OSSEO_HOTKEY; $s.WindowStyle = 7; $s.Description = 'Osseo stop'; $s.Save()";
const READ = "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:OSSEO_LNK); [ordered]@{ target = $s.TargetPath; arguments = $s.Arguments; hotkey = $s.Hotkey; description = $s.Description } | ConvertTo-Json -Compress";

export interface WindowsShortcutDeps {
  env?: NodeJS.ProcessEnv;
  cliEntry?: string;
  node?: string;
  exists?: (file: string) => boolean;
  /** Runs one of the two constant PowerShell scripts with extra environment values. */
  powershell?: (script: string, env: Record<string, string>) => Promise<{ status: number | null; stdout: string; stderr: string }>;
}

function defaultPowershell(script: string, extra: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, ...extra }, timeout: 30_000, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
      resolve({ status: error === null ? 0 : 1, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

interface Link { target?: string; arguments?: string; hotkey?: string; description?: string }

export async function windowsShortcutCommand(sub: "status" | "install" | "remove", options: { apply: boolean; binding?: string }, deps: WindowsShortcutDeps = {}): Promise<Output> {
  const command = `shortcut ${sub}`;
  const fail = (error: string, data?: unknown): Output => ({ ok: false, command, error, ...(data === undefined ? {} : { data }) });
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  const powershell = deps.powershell ?? defaultPowershell;
  if (env.APPDATA === undefined || env.APPDATA === "") return fail("appdata_not_set");
  const link = path.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", LINK_NAME);
  const binding = options.binding ?? WINDOWS_DEFAULT_BINDING;
  if (sub === "install" && !BINDING.test(binding)) return fail("invalid_binding: use Ctrl and/or Alt, optionally Shift, then a letter, digit or F1 to F12, such as Ctrl+Alt+Shift+X");

  const read = async (): Promise<Link | undefined> => {
    if (!exists(link)) return undefined;
    const result = await powershell(READ, { OSSEO_LNK: link });
    try { return result.status === 0 ? JSON.parse(result.stdout) as Link : {}; } catch { return {}; }
  };

  if (sub === "status") {
    const current = await read();
    return { ok: true, command, data: { supported: true, installed: current !== undefined, binding: current?.hotkey ?? null, link } };
  }

  const current = await read();
  // A file with this name that Osseo did not write is left alone.
  if (current !== undefined && current.description !== "Osseo stop") return fail("binding_conflict: a different shortcut named \"Osseo stop\" exists; not changed", { link });

  if (sub === "remove") {
    if (!options.apply) return { ok: true, command, data: { applied: false, link, hint: "Run again with --apply to remove." } };
    await rm(link, { force: true });
    return { ok: true, command, data: { applied: true, removed: current !== undefined, link } };
  }

  // The release folder's launcher stays at the same path across updates.
  const installed = env.LOCALAPPDATA === undefined ? "" : path.join(env.LOCALAPPDATA, "Osseo", "current", "bin", "osseo.mjs");
  const cli = deps.cliEntry ?? (installed !== "" && exists(installed) ? installed : path.resolve(process.argv[1] ?? ""));
  if (cli === "" || !exists(cli)) return fail("cli_entry_not_found: cannot locate the osseo CLI entry");
  if (cli.includes("\"")) return fail("cli_entry_invalid");
  const node = deps.node ?? process.execPath;
  const args = `"${cli}" agent stop --reason shortcut`;
  if (!options.apply) return { ok: true, command, data: { applied: false, link, binding, target: node, arguments: args, hint: "Run again with --apply to install." } };
  await mkdir(path.dirname(link), { recursive: true });
  const written = await powershell(CREATE, { OSSEO_LNK: link, OSSEO_NODE: node, OSSEO_ARGS: args, OSSEO_HOTKEY: binding });
  if (written.status !== 0) return fail(`shortcut_write_failed: ${written.stderr.trim().slice(0, 300)}`);
  return { ok: true, command, data: { applied: true, link, binding, note: "If the keys do nothing, sign out and in once: Explorer reads Start menu hotkeys." } };
}
