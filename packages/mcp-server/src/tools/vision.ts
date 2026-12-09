import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { classifyAppSensitivity, evaluateSafety, rankVisionTargets, toolFailure, toolSuccess, type DesktopWindowContext, type ToolResult, type VisionGroundingResult } from "@osseo/core";
import { z } from "zod";
import type { OsseoMcpContext } from "../context.js";
import { runTool, type OsseoToolDefinition, type AnyOsseoToolDefinition } from "../tool-runner.js";

const activeWindow = z.object({ windowId: z.string().trim().min(1).max(200).optional(), appName: z.string().trim().min(1).max(200).optional(), title: z.string().trim().min(1).max(500).optional(), pid: z.number().int().min(1).optional() }).strict();
const base = { imagePath: z.string().trim().min(1).max(1000), activeWindow: activeWindow.optional() };
const analyzeInput = z.object({ ...base, maxItems: z.number().int().min(1).max(1000).optional(), redactionMode: z.enum(["standard", "strict"]).optional() }).strict();
const findInput = z.object({ ...base, query: z.string().trim().min(1).max(500), match: z.enum(["exact", "contains", "fuzzy"]).optional(), limit: z.number().int().min(1).max(100).optional() }).strict();
const targetInput = z.object({ ...base, query: z.string().trim().min(1).max(500), targetType: z.enum(["text", "button", "input", "region"]).optional(), limit: z.number().int().min(1).max(20).optional() }).strict();
const screenTextInput = z.object({ query: z.string().trim().min(1).max(500), match: z.enum(["exact", "contains"]).optional(), activeWindow: activeWindow.optional(), limit: z.number().int().min(1).max(100).optional() }).strict();
type Base = z.infer<typeof analyzeInput>;

function visionSafetyInput(input: Base): { filePath: string; appName?: string; dataSensitivity?: "sensitive" } {
  const appName = input.activeWindow?.appName;
  const sensitivity = classifyAppSensitivity(appName === undefined ? {} : { appName });
  return {
    filePath: input.imagePath,
    ...(appName === undefined ? {} : { appName }),
    ...(sensitivity === "communication" ? { dataSensitivity: "sensitive" as const } : {})
  };
}

function inside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function matches(expected: DesktopWindowContext, actual: DesktopWindowContext): boolean {
  return (expected.windowId === undefined || expected.windowId === actual.windowId) && (expected.appName === undefined || expected.appName === actual.appName) && (expected.pid === undefined || expected.pid === actual.pid) && (expected.title === undefined || expected.title === actual.title);
}

async function prepare(input: Base, context: OsseoMcpContext): Promise<VisionGroundingResult | { imagePath: string; source: "osseo_screenshot" | "osseo_output"; basename: string; sensitivity: ReturnType<typeof classifyAppSensitivity> }> {
  let actual: DesktopWindowContext | undefined;
  if (input.activeWindow !== undefined) {
    const expected: DesktopWindowContext = {
      ...(input.activeWindow.windowId === undefined ? {} : { windowId: input.activeWindow.windowId }),
      ...(input.activeWindow.appName === undefined ? {} : { appName: input.activeWindow.appName }),
      ...(input.activeWindow.title === undefined ? {} : { title: input.activeWindow.title }),
      ...(input.activeWindow.pid === undefined ? {} : { pid: input.activeWindow.pid })
    };
    const current = await context.linux.getActiveWindow();
    if (!current.supported || current.activeWindow === undefined) return failResult("active_window_unavailable");
    if (!matches(expected, current.activeWindow)) return failResult("active_window_mismatch");
    actual = current.activeWindow;
  }
  const candidateAppName = actual?.appName ?? input.activeWindow?.appName;
  const sensitivity = classifyAppSensitivity(candidateAppName === undefined ? {} : { appName: candidateAppName });
  if (sensitivity === "credential_or_security") return failResult("protected_window_unsupported");
  const safety = evaluateSafety(
    {
      tool: "vision.analyze_image",
      actionType: "file_read",
      filePath: input.imagePath,
      ...(actual?.appName === undefined ? {} : { appName: actual.appName }),
      ...(sensitivity === "communication" ? { dataSensitivity: "sensitive" as const } : {})
    },
    context.policy,
    { osseoDir: context.config.osseoDir }
  );
  if (!safety.allowed) return failResult(safety.blocked ? "safety_blocked" : "approval_required");
  let resolved: string;
  try {
    resolved = await realpath(input.imagePath);
    const stats = await lstat(resolved);
    if (!stats.isFile() || stats.size > 20 * 1024 * 1024) return failResult("image_path_invalid");
    const header = await readFile(resolved, { encoding: null, flag: "r" });
    const png = header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const jpg = header[0] === 0xff && header[1] === 0xd8;
    const webp = header.subarray(0, 4).toString() === "RIFF" && header.subarray(8, 12).toString() === "WEBP";
    const bmp = header.subarray(0, 2).toString() === "BM";
    const tiff = header.subarray(0, 4).toString() === "II*\u0000" || header.subarray(0, 4).toString() === "MM\u0000*";
    if (!(png || jpg || webp || bmp || tiff)) return failResult("unsupported_image_format");
  } catch {
    return failResult("image_path_invalid");
  }
  // Resolved like the picture's own path: a linked folder, or a Windows short name such as RUNNER~1, would
  // otherwise make Osseo's own screenshot look like it is somewhere else.
  const screenshots = await realpath(path.join(context.config.osseoDir, "screenshots")).catch(() => path.join(context.config.osseoDir, "screenshots"));
  const outputs = await realpath(path.join(context.config.osseoDir, "outputs")).catch(() => path.join(context.config.osseoDir, "outputs"));
  const source = inside(resolved, screenshots) ? "osseo_screenshot" : inside(resolved, outputs) ? "osseo_output" : undefined;
  if (source === undefined) return failResult("image_path_not_approved");
  return { imagePath: resolved, source, basename: path.basename(resolved), sensitivity };
}

function failResult(reason: string): VisionGroundingResult {
  return { supported: false, backend: "unavailable", mode: "ocr", textItems: [], groups: [], targetCandidates: [], warnings: [], redactionCounts: {}, truncated: false, reason };
}

function recoveryHint(reason: string): string | undefined {
  if (reason === "ocr_timeout" || reason === "ocr_failed") return "Recovery: capture a fresh active-window-only screenshot (smaller image, faster OCR) and retry; full-screen images are slower to analyze.";
  if (reason === "active_window_mismatch" || reason === "active_window_unavailable") return "Recovery: re-observe with computer.observe_state, then capture a fresh screenshot before retrying.";
  return undefined;
}

function failure(tool: string, result: VisionGroundingResult) {
  const hint = recoveryHint(result.reason);
  return toolFailure({ tool, riskLevel: result.reason.includes("protected") ? "blocked" : "low", error: { code: result.reason, message: "Vision analysis was not performed." }, observations: hint === undefined ? [result.reason] : [result.reason, hint] });
}

async function analyze(input: Base, context: OsseoMcpContext, mode: "ocr" | "layout" | "target_search" = "ocr"): Promise<VisionGroundingResult> {
  const prepared = await prepare(input, context);
  if ("supported" in prepared) return prepared;
  if (context.linux.analyzeImage === undefined) return failResult("ocr_backend_unavailable");
  return context.linux.analyzeImage({ imagePath: prepared.imagePath, source: prepared.source, basename: prepared.basename, mode, maxItems: input.maxItems ?? 500 });
}

/**
 * Fresh full-screen OCR matched against a query, in absolute screen coordinates. Read-only:
 * it never clicks or types. desktop.click uses it as the label fallback when AT-SPI has no match.
 */
const HALT_CODES = new Set(["pause_requested", "emergency_stop_requested", "human_takeover_active"]);

function sameWindow(window: DesktopWindowContext): DesktopWindowContext {
  const { title: _title, ...rest } = window;
  return rest.windowId === undefined && rest.pid === undefined ? window : rest;
}

/** OCR results by the picture's content: the same pixels are never read twice within a minute. */
const OCR_CACHE = new Map<string, { at: number; data: VisionGroundingResult }>();
const OCR_CACHE_MS = 60_000;

/** A window rectangle as a screenshot region: whole pixels, on screen, or undefined when nothing usable remains. */
export function regionFromBounds(bounds: { x: number; y: number; width: number; height: number } | undefined): { x: number; y: number; width: number; height: number } | undefined {
  if (bounds === undefined) return undefined;
  const left = Math.round(bounds.x);
  const top = Math.round(bounds.y);
  const x = Math.max(0, left);
  const y = Math.max(0, top);
  // Only the part cut off at the screen edge shortens the picture; rounding a position never does.
  const width = Math.round(bounds.width) - (x - left);
  const height = Math.round(bounds.height) - (y - top);
  return width > 8 && height > 8 ? { x, y, width, height } : undefined;
}

export async function findScreenTextMatches(
  context: OsseoMcpContext,
  input: { query: string; match?: "exact" | "contains"; limit?: number; region?: { x: number; y: number; width: number; height: number } | undefined }
): Promise<ToolResult<unknown>> {
  const region = input.region === undefined ? undefined : regionFromBounds(input.region);
  const current = await context.linux.getActiveWindow();
  if (!current.supported || current.activeWindow === undefined) return failure("vision.find_text_on_screen", failResult("active_window_unavailable"));
  const filename = `screen-ocr-${context.sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}-${randomUUID()}.png`;
  const screenshotTool = context.tools?.get("desktop.screenshot");
  let capturePath: string | undefined;
  if (screenshotTool !== undefined) {
    const captureResult = await runTool(screenshotTool, { outputDir: path.join(context.config.osseoDir, "screenshots"), filename, format: "png", ...(region === undefined ? {} : { region }) }, context);
    const captureData = captureResult.data as { path?: unknown } | null;
    if (!captureResult.ok || typeof captureData?.path !== "string") {
      // A pause, stop or takeover is the operator's doing: pass it on as itself, not as a capture failure.
      const code = captureResult.error?.code;
      if (code !== undefined && HALT_CODES.has(code)) return toolFailure({ tool: "vision.find_text_on_screen", riskLevel: "low", error: { code, message: captureResult.error?.message ?? "Execution is halted by the operator." }, observations: [code] });
      return toolFailure({ tool: "vision.find_text_on_screen", riskLevel: "low", error: { code: "screen_capture_failed", message: captureResult.error?.message ?? "Fresh screen capture failed." }, observations: [code ?? "screen_capture_failed"] });
    }
    capturePath = captureData.path;
  } else {
    const screenshotPath = path.join(context.config.osseoDir, "screenshots", filename);
    const captureFn = () => context.linux.screenshot({ path: screenshotPath, format: "png" });
    const capture = context.overlayScreenshotSuppression === undefined
      ? await captureFn()
      : await context.overlayScreenshotSuppression(captureFn);
    if (capture.supported !== true || capture.path === undefined) return toolFailure({ tool: "vision.find_text_on_screen", riskLevel: "low", error: { code: "screen_capture_failed", message: capture.reason }, observations: [capture.reason] });
    capturePath = capture.path;
  }
  // Same pixels as a recent read: reuse it instead of running the OCR engine again.
  let hash: string | undefined;
  try { hash = createHash("sha256").update(await readFile(capturePath)).digest("hex"); } catch { hash = undefined; }
  const cacheKey = hash === undefined ? undefined : `${context.sessionId}:${hash}`;
  const cached = cacheKey === undefined ? undefined : OCR_CACHE.get(cacheKey);
  let data: VisionGroundingResult;
  try {
    data = cached !== undefined && Date.now() - cached.at < OCR_CACHE_MS
      ? cached.data
      // Same window, by id and process: its title may change while it loads, which is not another window.
      : await analyze({ imagePath: capturePath, activeWindow: sameWindow(current.activeWindow) }, context);
  } finally {
    // This capture was only for reading its text: keeping a picture of the screen would serve nothing.
    await rm(capturePath, { force: true }).catch(() => undefined);
  }
  if (!data.supported) return failure("vision.find_text_on_screen", data);
  if (cacheKey !== undefined && cached === undefined) {
    if (OCR_CACHE.size > 20) OCR_CACHE.delete(OCR_CACHE.keys().next().value as string);
    OCR_CACHE.set(cacheKey, { at: Date.now(), data });
  }
  const query = input.query.toLowerCase();
  // A window-sized picture has its own origin: put the boxes back in screen coordinates.
  const dx = region?.x ?? 0;
  const dy = region?.y ?? 0;
  const shift = (box: { x: number; y: number; width: number; height: number }) => ({ ...box, x: box.x + dx, y: box.y + dy });
  // OCR gives single words; a query of several words is also matched against the words joined along each line.
  const items = /\s/.test(query.trim()) ? [...data.textItems, ...ocrPhrases(data.textItems)] : data.textItems;
  const matches = items
    .filter((item) => input.match === "exact" ? item.text.toLowerCase() === query : item.text.toLowerCase().includes(query))
    .slice(0, input.limit ?? 20)
    .map((item) => ({ ...item, screenBounds: shift(item.bounds), screenCenter: { x: item.center.x + dx, y: item.center.y + dy }, coordinateSpace: "screen" as const }));
  return toolSuccess({ tool: "vision.find_text_on_screen", riskLevel: "low", data: { activeWindow: current.activeWindow, matches, warnings: [...data.warnings, "Coordinates are absolute screen suggestions only; revalidate active-window context before any click."], truncated: data.truncated }, observations: ["Captured fresh local OCR suggestions; no click occurred."] });
}

type OcrItem = { text: string; bounds: { x: number; y: number; width: number; height: number }; center: { x: number; y: number } };

/**
 * Words on one line joined into runs: neighbours whose centers are within half a word's height vertically and whose
 * gap is under two heights. Each run keeps the union box, so a match on "Edit Mode" still has a place to point at.
 */
export function ocrPhrases<T extends OcrItem>(words: readonly T[]): T[] {
  const sorted = [...words].sort((a, b) => a.center.y - b.center.y || a.bounds.x - b.bounds.x);
  const lines: T[][] = [];
  for (const word of sorted) {
    const line = lines.find((candidate) => {
      const last = candidate[candidate.length - 1]!;
      return Math.abs(last.center.y - word.center.y) <= Math.max(last.bounds.height, word.bounds.height) / 2;
    });
    if (line === undefined) lines.push([word]); else line.push(word);
  }
  const phrases: T[] = [];
  for (const line of lines) {
    line.sort((a, b) => a.bounds.x - b.bounds.x);
    let run: T[] = [];
    const flush = (): void => {
      if (run.length > 1) {
        const x = Math.min(...run.map((w) => w.bounds.x));
        const y = Math.min(...run.map((w) => w.bounds.y));
        const right = Math.max(...run.map((w) => w.bounds.x + w.bounds.width));
        const bottom = Math.max(...run.map((w) => w.bounds.y + w.bounds.height));
        phrases.push({ ...run[0]!, text: run.map((w) => w.text).join(" "), bounds: { x, y, width: right - x, height: bottom - y }, center: { x: Math.round((x + right) / 2), y: Math.round((y + bottom) / 2) } });
      }
      run = [];
    };
    for (const word of line) {
      const last = run[run.length - 1];
      if (last !== undefined && word.bounds.x - (last.bounds.x + last.bounds.width) > 2 * Math.max(last.bounds.height, word.bounds.height)) flush();
      run.push(word);
    }
    flush();
  }
  return phrases;
}

export function createVisionTools(): AnyOsseoToolDefinition<OsseoMcpContext>[] {
  const analyzeTool: OsseoToolDefinition<z.infer<typeof analyzeInput>, VisionGroundingResult, OsseoMcpContext> = {
    name: "vision.analyze_image",
    description: "Runs bounded local OCR on an approved screenshot or output image; never clicks. Repeat queries on the same image reuse cached OCR; prefer active-window-only screenshots for faster OCR.",
    riskLevel: "low",
    inputSchema: analyzeInput,
    mcpInputSchema: {
      type: "object",
      properties: { imagePath: { type: "string" }, activeWindow: { type: "object" }, maxItems: { type: "integer", minimum: 1, maximum: 1000 }, redactionMode: { type: "string", enum: ["standard", "strict"] } },
      required: ["imagePath"],
      additionalProperties: false
    },
    inputSummary: "Analyze approved local image",
    auditInputSummary: () => "Analyze local image; path omitted.",
    auditOutputSummary: (result) => result.ok ? `Vision OCR returned ${result.data?.textItems.length ?? 0} redacted items.` : result.error?.code ?? "Vision failed.",
    safety: { actionType: "file_read", getInput: visionSafetyInput },
    async handler(input, context) {
      const started = Date.now();
      const data = await analyze(input, context);
      const ocrMs = Date.now() - started;
      return data.supported
        ? toolSuccess({ tool: "vision.analyze_image", riskLevel: "low", data, observations: [`Local OCR only; no click or upload occurred (OCR took ${ocrMs}ms; repeat queries on this image reuse the cached result).`] })
        : failure("vision.analyze_image", data);
    }
  };

  const findText: OsseoToolDefinition<z.infer<typeof findInput>, unknown, OsseoMcpContext> = {
    name: "vision.find_text",
    description: "Finds bounded redacted OCR text and image-relative centers; never clicks. Shares cached OCR with analyze/find_target on the same image.",
    riskLevel: "low",
    inputSchema: findInput,
    mcpInputSchema: {
      type: "object",
      properties: { imagePath: { type: "string" }, query: { type: "string" }, match: { type: "string", enum: ["exact", "contains", "fuzzy"] }, activeWindow: { type: "object" }, limit: { type: "integer", minimum: 1, maximum: 100 } },
      required: ["imagePath", "query"],
      additionalProperties: false
    },
    inputSummary: "Find OCR text",
    auditInputSummary: () => "Find OCR text; query and path omitted.",
    auditOutputSummary: (result) => result.ok ? "Vision text matches returned without logging OCR text." : result.error?.code ?? "Vision failed.",
    safety: { actionType: "file_read", getInput: visionSafetyInput },
    async handler(input, context) {
      const started = Date.now();
      const data = await analyze({ ...input, maxItems: 1000 }, context);
      const ocrMs = Date.now() - started;
      if (!data.supported) return failure("vision.find_text", data);
      const query = input.query.toLowerCase();
      const matched = data.textItems.filter((item) => input.match === "exact" ? item.text.toLowerCase() === query : item.text.toLowerCase().includes(query)).slice(0, input.limit ?? 20);
      return toolSuccess({ tool: "vision.find_text", riskLevel: "low", data: { image: data.image, matches: matched, warnings: data.warnings, truncated: data.truncated }, observations: [`Returned image-relative text bounds only; no click occurred (OCR took ${ocrMs}ms).`] });
    }
  };

  const findTarget: OsseoToolDefinition<z.infer<typeof targetInput>, unknown, OsseoMcpContext> = {
    name: "vision.find_target",
    description: "Ranks visible OCR target candidates with image-relative coordinates; never clicks or types. Shares cached OCR with analyze/find_text on the same image.",
    riskLevel: "low",
    inputSchema: targetInput,
    mcpInputSchema: {
      type: "object",
      properties: { imagePath: { type: "string" }, query: { type: "string" }, targetType: { type: "string", enum: ["text", "button", "input", "region"] }, activeWindow: { type: "object" }, limit: { type: "integer", minimum: 1, maximum: 20 } },
      required: ["imagePath", "query"],
      additionalProperties: false
    },
    inputSummary: "Find OCR target",
    auditInputSummary: () => "Find OCR target; query and path omitted.",
    auditOutputSummary: (result) => result.ok ? "Vision candidates returned without logging OCR labels." : result.error?.code ?? "Vision failed.",
    safety: { actionType: "file_read", getInput: visionSafetyInput },
    async handler(input, context) {
      const started = Date.now();
      const data = await analyze({ ...input, maxItems: 1000 }, context, "target_search");
      const ocrMs = Date.now() - started;
      if (!data.supported) return failure("vision.find_target", data);
      const candidates = rankVisionTargets(data.textItems, `${input.query} ${input.targetType ?? ""}`, input.limit ?? 5);
      return toolSuccess({ tool: "vision.find_target", riskLevel: "low", data: { image: data.image, candidates, warnings: [...data.warnings, "Coordinates are image-relative. Use desktop.click dryRun separately after active-window validation."], truncated: data.truncated }, observations: [`Returned suggestions only; no desktop action occurred (OCR took ${ocrMs}ms).`] });
    }
  };

  const findTextOnScreen: OsseoToolDefinition<z.infer<typeof screenTextInput>, unknown, OsseoMcpContext> = {
    name: "vision.find_text_on_screen",
    description: "Captures a fresh full-screen image and returns OCR suggestions in absolute screen coordinates; never clicks or types.",
    riskLevel: "low",
    inputSchema: screenTextInput,
    mcpInputSchema: { type: "object", properties: { query: { type: "string" }, match: { type: "string", enum: ["exact", "contains"] }, activeWindow: { type: "object" }, limit: { type: "integer", minimum: 1, maximum: 100 } }, required: ["query"], additionalProperties: false },
    inputSummary: "Find text on screen",
    auditInputSummary: () => "Fresh screen OCR; query omitted.",
    auditOutputSummary: (result) => result.ok ? "Fresh screen OCR suggestions returned without logging OCR text." : result.error?.code ?? "Screen OCR failed.",
    safety: { actionType: "file_read", getInput: (input) => ({ ...(input.activeWindow?.appName === undefined ? {} : { appName: input.activeWindow.appName }), ...(input.activeWindow?.appName !== undefined && classifyAppSensitivity({ appName: input.activeWindow.appName }) === "communication" ? { dataSensitivity: "sensitive" as const } : {}) }) },
    async handler(input, context) {
      return findScreenTextMatches(context, { query: input.query, ...(input.match === undefined ? {} : { match: input.match }), ...(input.limit === undefined ? {} : { limit: input.limit }) });
    }
  };

  return [analyzeTool, findText, findTarget, findTextOnScreen];
}
