import { readdir } from "node:fs/promises";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  classifyAppSensitivity,
  createGuideSuggestion,
  type AppDetectionResult,
  type AppOpenResult,
  type AppStrategyResult,
  type AppStrategyTaskType,
  type AutomationStrategy,
  type DesktopCapabilitiesResult,
  type AppSensitivity,
  type GuideCreateStepsInput,
  type GuideWorkflowKind,
  type InstalledAppSummary,
  type RuntimePolicy
} from "@osseo/core";
import {
  findCommandPath,
  listDesktopEntries,
  parseDesktopExec,
  type DesktopEntry,
  type LinuxLookupContext
} from "./dependencies.js";
import { getLinuxDesktopCapabilities } from "./desktop.js";

function slugify(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return slug.length > 0 ? slug : "unknown";
}

function strategiesFor(
  found: boolean,
  policy: RuntimePolicy,
  capabilities?: DesktopCapabilitiesResult
): AutomationStrategy[] {
  if (!found) {
    return ["guide_only"];
  }

  const strategies: AutomationStrategy[] = ["cli_or_script"];

  if (capabilities?.accessibility.supported === true) {
    strategies.push("accessibility");
  }

  if (
    (policy.allowGenericClick || policy.allowGenericType) &&
    capabilities?.guiInput.supported === true &&
    capabilities.windowFocus.supported === true
  ) {
    strategies.push("gui_control");
  }

  strategies.push("guide_only");
  return strategies;
}

function guideKindForDetection(found: boolean, sensitivity: AppSensitivity): GuideWorkflowKind | undefined {
  if (!found) {
    return "unknown_app";
  }

  if (sensitivity !== "normal" && sensitivity !== "unknown") {
    return "sensitive_app";
  }

  return undefined;
}

function guideSuggestionForDetection(input: {
  appName: string;
  appId: string;
  found: boolean;
  sensitivity: AppSensitivity;
  reason: string;
  availableStrategies: AutomationStrategy[];
  taskType?: AppStrategyTaskType;
}) {
  const guideInput: GuideCreateStepsInput = {
    workflowGoal: `Use ${input.appName} safely with manual guide mode.`,
    appName: input.appName,
    appId: input.appId,
    reason: input.reason,
    availableStrategies: input.availableStrategies,
    knownAppSensitivity: input.sensitivity
  };
  const workflowKind = guideKindForDetection(input.found, input.sensitivity);

  if (workflowKind !== undefined) {
    guideInput.workflowKind = workflowKind;
  }

  if (input.taskType !== undefined) {
    guideInput.taskType = input.taskType;
  }

  return createGuideSuggestion(guideInput);
}

function detectionFromDesktopEntry(
  appName: string,
  entry: DesktopEntry,
  policy: RuntimePolicy,
  executablePath?: string,
  capabilities?: DesktopCapabilitiesResult
): AppDetectionResult {
  const appId = slugify(entry.appId);
  const availableStrategies = strategiesFor(true, policy, capabilities);
  const appSensitivity = classifyAppSensitivity({ appId: entry.appId, appName: entry.displayName });
  const reason = `Found generic Linux desktop entry for ${appName}.`;
  const result: AppDetectionResult = {
    found: true,
    appId,
    displayName: entry.displayName,
    desktopEntryPath: entry.desktopEntryPath,
    adapterAvailable: false,
    availableStrategies,
    recommendedStrategy: "guide_only",
    appSensitivity,
    reason,
    guideSuggestion: guideSuggestionForDetection({
      appName: entry.displayName,
      appId,
      found: true,
      sensitivity: appSensitivity,
      reason,
      availableStrategies
    })
  };

  if (executablePath !== undefined) {
    result.executablePath = executablePath;
  }

  return result;
}

async function executableForDesktopEntry(entry: DesktopEntry, context: LinuxLookupContext): Promise<string | undefined> {
  if (entry.command === undefined) {
    return undefined;
  }

  return findCommandPath(entry.command, context);
}

async function findDesktopEntry(appName: string, context: LinuxLookupContext): Promise<DesktopEntry | undefined> {
  const query = appName.trim().toLowerCase();
  const entries = await listDesktopEntries(context);

  return (
    entries.find((entry) => entry.appId.toLowerCase() === query || entry.displayName.toLowerCase() === query) ??
    entries.find((entry) => entry.appId.toLowerCase().includes(query) || entry.displayName.toLowerCase().includes(query))
  );
}

export async function detectLinuxApp(
  input: { appName: string },
  policy: RuntimePolicy,
  context: LinuxLookupContext = {}
): Promise<AppDetectionResult> {
  const capabilities = await getLinuxDesktopCapabilities(context);
  const commandPath = await findCommandPath(input.appName, context);

  if (commandPath !== undefined) {
    const appId = slugify(input.appName);
    const availableStrategies = strategiesFor(true, policy, capabilities);
    const appSensitivity = classifyAppSensitivity({ appId: input.appName, appName: input.appName });
    const reason = "Found command on PATH.";

    return {
      found: true,
      appId,
      displayName: input.appName,
      executablePath: commandPath,
      adapterAvailable: false,
      availableStrategies,
      recommendedStrategy: "guide_only",
      appSensitivity,
      reason,
      guideSuggestion: guideSuggestionForDetection({
        appName: input.appName,
        appId,
        found: true,
        sensitivity: appSensitivity,
        reason,
        availableStrategies
      })
    };
  }

  const desktopEntry = await findDesktopEntry(input.appName, context);

  if (desktopEntry !== undefined) {
    return detectionFromDesktopEntry(
      input.appName,
      desktopEntry,
      policy,
      await executableForDesktopEntry(desktopEntry, context),
      capabilities
    );
  }

  const appId = `unknown:${slugify(input.appName)}`;
  const appSensitivity = classifyAppSensitivity({ appName: input.appName });
  const availableStrategies: AutomationStrategy[] = ["guide_only"];
  const reason = "No adapter, CLI, API, browser, accessibility, or GUI method is available yet.";

  return {
    found: false,
    appId,
    adapterAvailable: false,
    availableStrategies,
    recommendedStrategy: "guide_only",
    appSensitivity,
    reason,
    guideSuggestion: guideSuggestionForDetection({
      appName: input.appName,
      appId,
      found: false,
      sensitivity: appSensitivity,
      reason,
      availableStrategies
    })
  };
}

async function listPathCommands(context: LinuxLookupContext): Promise<InstalledAppSummary[]> {
  const seen = new Set<string>();
  const apps: InstalledAppSummary[] = [];
  const pathDirs = (context.env?.PATH ?? process.env.PATH ?? "").split(path.delimiter).filter(Boolean);

  for (const dir of pathDirs) {
    let names: string[];

    try {
      names = await readdir(dir);
    } catch {
      continue;
    }

    for (const name of names) {
      if (seen.has(name)) {
        continue;
      }

      const executablePath = await findCommandPath(name, context);

      if (executablePath === undefined) {
        continue;
      }

      seen.add(name);
      apps.push({
        appId: slugify(name),
        displayName: name,
        command: name,
        executablePath
      });
    }
  }

  return apps;
}

export async function listInstalledLinuxApps(
  input: { query?: string; limit?: number },
  context: LinuxLookupContext = {}
): Promise<{ apps: InstalledAppSummary[]; truncated: boolean }> {
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 500);
  const query = input.query?.trim().toLowerCase();
  const byId = new Map<string, InstalledAppSummary>();

  for (const entry of await listDesktopEntries(context)) {
    if (entry.noDisplay) {
      continue;
    }

    const summary: InstalledAppSummary = {
      appId: slugify(entry.appId),
      displayName: entry.displayName,
      desktopEntryPath: entry.desktopEntryPath
    };
    const executablePath = await executableForDesktopEntry(entry, context);

    if (entry.command !== undefined) {
      summary.command = entry.command;
    }

    if (executablePath !== undefined) {
      summary.executablePath = executablePath;
    }

    byId.set(`desktop:${entry.appId}`, summary);
  }

  for (const command of await listPathCommands(context)) {
    byId.set(`command:${command.displayName}`, command);
  }

  let apps = [...byId.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));

  if (query !== undefined && query.length > 0) {
    apps = apps.filter(
      (app) => app.displayName.toLowerCase().includes(query) || app.appId.toLowerCase().includes(query)
    );
  }

  return {
    apps: apps.slice(0, limit),
    truncated: apps.length > limit
  };
}

export async function getLinuxAppStrategy(
  input: { appName: string; taskType?: AppStrategyTaskType },
  policy: RuntimePolicy,
  context: LinuxLookupContext = {}
): Promise<AppStrategyResult> {
  const detection = await detectLinuxApp({ appName: input.appName }, policy, context);
  const capabilities = await getLinuxDesktopCapabilities(context);
  const strategyResult: AppStrategyResult = {
    ...detection,
    taskType: input.taskType ?? "unknown"
  };

  strategyResult.recommendedStrategy = routeLinuxAppStrategy(strategyResult, capabilities);

  strategyResult.guideSuggestion = guideSuggestionForDetection({
    appName: detection.displayName ?? input.appName,
    appId: detection.appId,
    found: detection.found,
    sensitivity: detection.appSensitivity,
    reason: detection.reason,
    availableStrategies: detection.availableStrategies,
    taskType: strategyResult.taskType
  });

  return strategyResult;
}

export function routeLinuxAppStrategy(
  input: Pick<AppStrategyResult, "found" | "availableStrategies" | "appSensitivity" | "taskType">,
  capabilities?: DesktopCapabilitiesResult
): AutomationStrategy {
  if (!input.found) {
    return "guide_only";
  }

  if (input.appSensitivity !== "normal" && input.appSensitivity !== "unknown") {
    return "guide_only";
  }

  if (input.availableStrategies.includes("cli_or_script")) {
    return "cli_or_script";
  }

  if (input.availableStrategies.includes("accessibility") && capabilities?.accessibility.supported === true) {
    return "accessibility";
  }

  if (
    input.availableStrategies.includes("gui_control") &&
    capabilities?.guiInput.supported === true &&
    capabilities.windowFocus.supported === true
  ) {
    return "gui_control";
  }

  return "guide_only";
}

export async function openLinuxApp(
  input: { appName: string; files?: string[] },
  policy: RuntimePolicy,
  context: LinuxLookupContext = {},
  /**
   * Background display only: arguments added after the app's own (browsers get their own profile), the environment
   * for this command, and the started process (to watch whether it stays up). stderr is piped when onSpawn is given.
   */
  launch: { args?: (command: string) => string[]; env?: (command: string, env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv; onSpawn?: (child: ChildProcess) => void } = {}
): Promise<AppOpenResult> {
  const detection = await detectLinuxApp({ appName: input.appName }, policy, context);

  if (!detection.found) {
    return {
      opened: false,
      appId: detection.appId,
      strategy: "guide_only",
      reason: "App was not found; guide mode is recommended."
    };
  }

  const desktopEntry = await findDesktopEntry(input.appName, context);
  const commandArgs =
    desktopEntry?.exec === undefined ? [detection.executablePath ?? input.appName] : parseDesktopExec(desktopEntry.exec);
  const command = commandArgs[0];
  // Files go last, after the app's own options; the caller has checked them against the path policy.
  const args = [...commandArgs.slice(1), ...(command === undefined || launch.args === undefined ? [] : launch.args(command)), ...(input.files ?? [])];

  if (command === undefined) {
    const result: AppOpenResult = {
      opened: false,
      appId: detection.appId,
      strategy: "guide_only",
      reason: "Detected app has no generic command to launch."
    };

    if (detection.displayName !== undefined) {
      result.displayName = detection.displayName;
    }

    return result;
  }

  const baseEnv = context.env ?? process.env;
  const child = spawn(command, args, {
    detached: true,
    stdio: ["ignore", "ignore", launch.onSpawn === undefined ? "ignore" : "pipe"],
    shell: false,
    env: launch.env === undefined ? baseEnv : launch.env(command, baseEnv)
  });
  // Wait for the spawn or its failure: a name that is not a program (on Windows, a command without
  // its .exe) must be reported as not opened, not as launched, and must not crash the server.
  const spawnError = await new Promise<Error | undefined>((resolve) => {
    child.once("error", (error) => resolve(error));
    child.once("spawn", () => resolve(undefined));
  });
  if (spawnError !== undefined) {
    const failed: AppOpenResult = {
      opened: false,
      appId: detection.appId,
      strategy: "cli_or_script",
      command: [command, ...args].join(" "),
      reason: `The app could not be started: ${spawnError.message}`
    };
    if (detection.displayName !== undefined) {
      failed.displayName = detection.displayName;
    }
    return failed;
  }
  child.unref();
  launch.onSpawn?.(child);

  const result: AppOpenResult = {
    opened: true,
    appId: detection.appId,
    strategy: "cli_or_script",
    command: [command, ...args].join(" "),
    reason: "Launched app through a generic Linux command or desktop entry."
  };

  if (detection.displayName !== undefined) {
    result.displayName = detection.displayName;
  }

  if (child.pid !== undefined) {
    result.pid = child.pid;
  }

  return result;
}

export const URL_OPEN_BROWSERS = ["firefox", "chromium", "chromium-browser", "google-chrome", "brave-browser", "microsoft-edge"] as const;
export type UrlOpenBrowser = (typeof URL_OPEN_BROWSERS)[number];

export interface UrlOpenResult {
  opened: boolean;
  url: string;
  launcher: string;
  pid?: number;
  reason: string;
}

/**
 * Opens an http(s) URL or local file:// URL without a shell. A named browser
 * gets `--new-tab` so an already-running instance reuses its window; otherwise
 * the desktop default handler (xdg-open) decides.
 */
export async function openLinuxUrl(
  input: { url: string; browser?: UrlOpenBrowser },
  context: LinuxLookupContext = {}
): Promise<UrlOpenResult> {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return { opened: false, url: input.url, launcher: "none", reason: "URL is not valid." };
  }
  if (!["http:", "https:", "file:"].includes(parsed.protocol)) {
    return { opened: false, url: input.url, launcher: "none", reason: "Only http, https, and file URLs can be opened." };
  }
  const launcherName = input.browser ?? "xdg-open";
  const launcherPath = await findCommandPath(launcherName, context);
  if (launcherPath === undefined) {
    return { opened: false, url: parsed.href, launcher: launcherName, reason: `${launcherName} is not installed or not on PATH.` };
  }
  const args = input.browser === undefined ? [parsed.href] : ["--new-tab", parsed.href];
  const child = spawn(launcherPath, args, { detached: true, stdio: "ignore", shell: false, env: context.env ?? process.env });
  const spawnError = await new Promise<Error | undefined>((resolve) => {
    child.once("error", (error) => resolve(error));
    child.once("spawn", () => resolve(undefined));
  });
  if (spawnError !== undefined) {
    return { opened: false, url: parsed.href, launcher: launcherName, reason: spawnError.message };
  }
  child.unref();
  return {
    opened: true,
    url: parsed.href,
    launcher: launcherName,
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    reason: input.browser === undefined ? "Opened with the desktop default handler." : `Opened in a new ${launcherName} tab.`
  };
}
