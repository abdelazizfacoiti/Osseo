/* The short form of `osseo doctor` for a person. `--json` keeps every detail. */

type Report = Record<string, unknown>;
const object = (value: unknown): Report => (value !== null && typeof value === "object" ? value as Report : {});

const CHECK_NAMES: Record<string, string> = {
  platform: "operating system", architecture: "x86_64 processor", node: "Node 20 or newer", python: "Python 3", x11: "a display (DISPLAY)",
  gtkProbe: "GTK for the cards and panel", mcpEntry: "the built server", mcpHandshake: "the server answers", windowsDesktop: "the Windows desktop helper"
};

export function doctorText(report: Report): string {
  const checks = object(report.checks);
  // Whether Codex is set up is not a health check: most people use another client.
  const failed = Object.entries(CHECK_NAMES).filter(([key]) => checks[key] === false).map(([, name]) => name);
  const desktop = object(report.desktopPlatform);
  const dependencies = Array.isArray(report.desktopDependencies) ? report.desktopDependencies.map(object) : [];
  const missing = dependencies.filter((entry) => entry.installed === false);
  const needed = missing.filter((entry) => entry.required === true);
  const row = (good: boolean, name: string, detail: string): string => `${good ? "OK  " : "FIX "}  ${name.padEnd(10)} ${detail}`;
  const lines = [
    `Osseo ${String(report.version ?? "")}`,
    row(failed.length === 0, "Checks", failed.length === 0 ? "all passed" : `failed: ${failed.join(", ")}`),
    row(report.config === "valid", "Settings", report.config === "valid" ? "valid" : String(report.config)),
    row(desktop.control === "full", "Desktop", `${String(desktop.control ?? "unknown")} control (${String(desktop.session ?? desktop.os ?? "unknown")})`)
  ];
  if (dependencies.length > 0) {
    lines.push(row(needed.length === 0, "Packages", missing.length === 0 ? "all installed" : `missing: ${missing.map((entry) => `${String(entry.name)} (${String(entry.impact)})`).join(", ")}. Run: osseo setup deps --apply`));
  }
  // Limits of a platform that works are notes, not warnings.
  const notes = desktop.control === "full" && Array.isArray(desktop.guidance) ? desktop.guidance.map(String) : [];
  if (notes.length > 0) lines.push("", ...notes.map((note) => `Note: ${note}`));
  lines.push("", failed.length === 0 && needed.length === 0 && report.config === "valid" ? "Ready. To prove it end to end: osseo selftest" : "Fix the lines marked FIX, then run osseo doctor again.", "All details: osseo doctor --json");
  return lines.join("\n");
}
