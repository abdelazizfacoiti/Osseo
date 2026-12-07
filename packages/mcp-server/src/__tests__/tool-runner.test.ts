import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  beginHandoff,
  endHandoff,
  acceptConfirmation,
  createTask,
  loadTask,
  ACTION_CARD_PAUSE_PREFIX,
  clearPause,
  readRunState,
  getDefaultPolicy,
  requestPause,
  requestStop,
  toolFailure,
  toolSuccess,
  type AuditLogEntry,
  type FailureEntry,
  type OverlayWidget,
  type RiskLevel,
  type ToolExecutionMetadata
} from "@osseo/core";
import type { OsseoMcpContext } from "../context.js";
import type { OverlayManager } from "@osseo/app-overlay";
import { ToolActionOverlay } from "../action-overlay.js";
import { runTool, type OsseoToolDefinition } from "../tool-runner.js";
import { createFileTools } from "../tools/file.js";
import { createDesktopTools } from "../tools/desktop.js";
import { createWindowTools } from "../tools/window.js";
import { createShellTools } from "../tools/shell.js";
import { createRunStepsTool } from "../tools/run-steps.js";
import { applyProductionExecutionMetadata } from "../tool-metadata.js";

const roots: string[] = [];
async function tempHome(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "osseo-runner-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function stateChanging(): ToolExecutionMetadata {
  return {
    executionClass: "state_changing",
    externalEffect: false,
    requiresDryRun: true,
    requiresConfirmationToken: true,
    requiresExactTarget: true,
    source: "base",
    availability: "available"
  };
}

function readOnly(): ToolExecutionMetadata {
  return {
    executionClass: "read_only",
    externalEffect: false,
    requiresDryRun: false,
    requiresConfirmationToken: false,
    requiresExactTarget: false,
    source: "base",
    availability: "available"
  };
}

function makeContext(home: string, logs: AuditLogEntry[]): OsseoMcpContext {
  return {
    sessionId: "test-session",
    config: { osseoDir: home, configPath: path.join(home, "config.json"), logFile: path.join(home, "logs", "audit.jsonl") },
    policy: getDefaultPolicy(),
    logger: { log: async (entry: AuditLogEntry) => { logs.push(entry); } },
    runtime: { version: "9.9.9-test", entryPath: "/opt/osseo/mcp-server/dist/index.js", startedAt: "2026-01-01T00:00:00.000Z" }
  } as unknown as OsseoMcpContext;
}

function writeTool(handler: (input: { value: string }) => Promise<unknown>, riskLevel: RiskLevel = "medium"): OsseoToolDefinition<{ value: string; dryRun?: boolean; confirmationToken?: string }, unknown> {
  return {
    name: "test.write",
    description: "Test write",
    riskLevel: "medium",
    inputSchema: z.object({ value: z.string().min(1), dryRun: z.boolean().optional(), confirmationToken: z.string().optional() }).strict(),
    mcpInputSchema: {},
    inputSummary: "Test write",
    safety: { actionType: "inspect" },
    preview: {
      isDryRun: (input) => input.dryRun === true,
      resolveEffect: (input) => ({ summary: `Write ${input.value}`, targetFingerprint: input.value, riskLevel, data: { value: input.value } })
    },
    execution: stateChanging(),
    handler: async (input) => {
      await handler(input);
      return toolSuccess({ tool: "test.write", riskLevel: "medium", data: { wrote: input.value } });
    }
  } as OsseoToolDefinition<{ value: string; dryRun?: boolean; confirmationToken?: string }, unknown>;
}

describe("governed tool runner", () => {
  it("records bounded per-phase timings without leaking arguments", async () => {
    const home = await tempHome();
    const logs: AuditLogEntry[] = [];
    const context = makeContext(home, logs);
    const tool = writeTool(async () => undefined);
    tool.execution = { ...stateChanging(), requiresConfirmationToken: false };
    const result = await runTool(tool, { value: "timing-secret" }, context);
    expect(result.ok).toBe(true);
    const timing = logs.at(-1)?.timings;
    expect(timing).toBeDefined();
    for (const value of Object.values(timing ?? {})) expect(value).toBeGreaterThanOrEqual(0);
    expect(timing?.total).toBe(logs.at(-1)?.durationMs);
    expect(JSON.stringify(timing)).not.toContain("timing-secret");
  });

  it("rejects invalid input before calling the handler", async () => {
    const home = await tempHome();
    const logs: AuditLogEntry[] = [];
    const handler = vi.fn(async () => undefined);
    const result = await runTool(writeTool(handler), { value: "" }, makeContext(home, logs));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("invalid_input");
    expect(handler).not.toHaveBeenCalled();
    expect(logs.at(-1)?.errorCode).toBe("invalid_input");
    // Names the field and the rule, never the value, so the failure log says what went wrong.
    expect(result.observations[0]).toMatch(/^No action was executed\. Not accepted: value: too_small\.$/);
    const extra = await runTool(writeTool(handler), { value: "ok", seconds: "secret-ish" }, makeContext(home, logs));
    expect(extra.observations[0]).toContain("unrecognized_keys seconds");
    expect(extra.observations[0]).not.toContain("secret-ish");
  });

  it("writes unexpected failures to the development log, redacted, and skips expected refusals", async () => {
    const home = await tempHome();
    const logs: AuditLogEntry[] = [];
    const failures: FailureEntry[] = [];
    const context = makeContext(home, logs);
    context.failureLog = { record: async (entry) => { failures.push(entry); } };

    const failing = writeTool(async () => undefined);
    failing.execution = { ...stateChanging(), requiresConfirmationToken: false };
    failing.handler = async () => toolFailure({ tool: "test.write", riskLevel: "medium", error: { code: "element_not_found", message: "No Save button. token=abc123" }, observations: ["Call see again."] });
    const failed = await runTool(failing, { value: "typed-secret-text" }, context);
    expect(failed.ok).toBe(false);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ sessionId: "test-session", tool: "test.write", errorCode: "element_not_found", serverVersion: "9.9.9-test", hint: "Call see again." });
    expect(failures[0]?.message).toContain("token=[redacted]");
    expect(JSON.stringify(failures[0])).not.toContain("abc123");
    expect(JSON.stringify(failures[0])).not.toContain("typed-secret-text");

    // A wrapper that passes the same error on is not a second failure.
    const wrapper = writeTool(async () => undefined);
    wrapper.name = "test.wrap";
    wrapper.execution = { ...stateChanging(), requiresConfirmationToken: false };
    wrapper.handler = async () => runTool(failing, { value: "inner" }, context);
    await runTool(wrapper, { value: "outer" }, context);
    expect(failures.map((entry) => entry.tool)).toEqual(["test.write", "test.write"]);
    failures.pop();

    // A confirmation prompt is the safety model working, not a defect to fix.
    const guarded = writeTool(async () => undefined);
    const asked = await runTool(guarded, { value: "needs approval" }, context);
    expect(asked.error?.code).toBe("confirmation_required");
    expect(failures).toHaveLength(1);

    // A failing log never changes the tool result.
    context.failureLog = { record: async () => { throw new Error("disk full"); } };
    const again = await runTool(failing, { value: "x" }, context);
    expect(again.error?.code).toBe("element_not_found");
  });

  it("previews, issues a token, executes once after acceptance, and audits provenance", async () => {
    const home = await tempHome();
    const logs: AuditLogEntry[] = [];
    const handler = vi.fn(async () => undefined);
    const tool = writeTool(handler);
    const context = makeContext(home, logs);

    const preview = await runTool(tool, { value: "hello", dryRun: true }, context);
    expect(preview.ok).toBe(true);
    expect(preview.preview).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    const tokenId = preview.confirmation?.tokenId;
    expect(tokenId).toMatch(/^conf_/);

    const blocked = await runTool(tool, { value: "hello", confirmationToken: tokenId }, context);
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe("confirmation_not_approved");
    expect(handler).not.toHaveBeenCalled();
    expect(JSON.stringify(logs.at(-1))).not.toContain(tokenId);

    await acceptConfirmation(home, tokenId!);
    const executed = await runTool(tool, { value: "hello", confirmationToken: tokenId }, context);
    expect(executed.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(executed.confirmation?.status).toBe("tokenAccepted");
    expect(executed.serverVersion).toBe("9.9.9-test");
    expect(executed.serverPath).toBe("/opt/osseo/mcp-server/dist/index.js");
    expect(logs.at(-1)).toMatchObject({ tool: "test.write", ok: true, serverVersion: "9.9.9-test", serverPath: "/opt/osseo/mcp-server/dist/index.js" });
    expect(JSON.stringify(logs)).not.toContain(tokenId);

    const reused = await runTool(tool, { value: "hello", confirmationToken: tokenId }, context);
    expect(reused.ok).toBe(false);
    expect(reused.error?.code).toBe("confirmation_token_not_found");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not execute blocked previews", async () => {
    const home = await tempHome();
    const handler = vi.fn(async () => undefined);
    const tool = writeTool(handler);
    tool.preview = { resolveEffect: () => ({ summary: "Blocked", riskLevel: "blocked", blocked: true, reasons: ["synthetic block"] }) };
    const result = await runTool(tool, { value: "hello" }, makeContext(home, []));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("safety_blocked");
    expect(handler).not.toHaveBeenCalled();
  });

  it("halts state-changing tools under stop while allowing read-only observation", async () => {
    const home = await tempHome();
    await requestStop(home, "test stop");
    const context = makeContext(home, []);
    const writeHandler = vi.fn(async () => undefined);
    const writeResult = await runTool(writeTool(writeHandler), { value: "hello" }, context);
    expect(writeResult.error?.code).toBe("emergency_stop_requested");
    expect(writeHandler).not.toHaveBeenCalled();

    const readTool: OsseoToolDefinition<Record<string, never>, unknown> = {
      name: "test.read",
      description: "Test read",
      riskLevel: "observe",
      inputSchema: z.object({}).strict(),
      mcpInputSchema: {},
      inputSummary: "Test read",
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: async () => toolSuccess({ tool: "test.read", riskLevel: "observe", data: { observed: true } })
    };
    const readResult = await runTool(readTool, {}, context);
    expect(readResult.ok).toBe(true);
  });

  it("refuses screen-reading tools during a human handoff and allows other reads", async () => {
    const home = await tempHome();
    await beginHandoff(home, { kind: "login", message: "Log in" });
    const context = makeContext(home, []);
    const makeRead = (name: string): OsseoToolDefinition<Record<string, never>, unknown> => ({
      name,
      description: name,
      riskLevel: "observe",
      inputSchema: z.object({}).strict(),
      mcpInputSchema: {},
      inputSummary: name,
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: async () => toolSuccess({ tool: name, riskLevel: "observe", data: { observed: true } })
    });
    for (const name of ["ui.tree", "clipboard.get", "vision.find_text_on_screen"]) {
      const blocked = await runTool(makeRead(name), {}, context);
      expect(blocked.error?.code, name).toBe("handoff_active");
    }
    expect((await runTool(makeRead("test.read"), {}, context)).ok).toBe(true);
    await endHandoff(home);
    expect((await runTool(makeRead("ui.tree"), {}, context)).ok).toBe(true);
  });

  it("pauses itself on a stuck loop and on the per-task action budget, and the card can resume", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const handler = vi.fn(async () => undefined);
    const tool: OsseoToolDefinition<{ value: string }, unknown> = {
      name: "test.direct",
      description: "Direct state-changing test tool",
      riskLevel: "low",
      inputSchema: z.object({ value: z.string() }).strict(),
      mcpInputSchema: {},
      inputSummary: "test.direct",
      safety: { actionType: "inspect" },
      execution: { ...stateChanging(), requiresDryRun: false, requiresConfirmationToken: false, requiresExactTarget: false },
      handler: async () => { await handler(); return toolSuccess({ tool: "test.direct", riskLevel: "low", data: {} }); }
    };
    let last = await runTool(tool, { value: "same" }, context);
    for (let index = 1; index < 10; index += 1) last = await runTool(tool, { value: "same" }, context);
    expect(handler).toHaveBeenCalledTimes(10);
    expect(last.observations?.join(" ")).toContain("paused itself");
    const state = await readRunState(home);
    expect(state.pause.reason?.startsWith(ACTION_CARD_PAUSE_PREFIX)).toBe(true);
    const halted = await runTool(tool, { value: "different" }, context);
    expect(halted.error?.code).toBe("pause_requested");
    expect(halted.error?.message).toContain("no visible change");

    await clearPause(home);
    const budgetHome = await tempHome();
    const budgetContext = makeContext(budgetHome, []);
    budgetContext.config.execution = { placement: "foreground", maxActionsPerTask: 3 };
    for (let index = 0; index < 3; index += 1) await runTool(tool, { value: `v${index}` }, budgetContext);
    expect((await readRunState(budgetHome)).pause.reason).toContain("3 actions ran");
  });

  it("refuses ui tools on a nested display because AT-SPI reaches the real desktop", async () => {
    const home = await tempHome();
    const context = { ...makeContext(home, []), linux: { backgroundDisplay: ":90" } } as unknown as OsseoMcpContext;
    const handler = vi.fn(async () => toolSuccess({ tool: "ui.tree", riskLevel: "observe", data: {} }));
    const uiTree: OsseoToolDefinition<Record<string, never>, unknown> = { name: "ui.tree", description: "x", riskLevel: "observe", inputSchema: z.object({}).strict(), mcpInputSchema: {}, inputSummary: "x", safety: { actionType: "observe" }, execution: readOnly(), handler };
    expect((await runTool(uiTree, {}, context)).error?.code).toBe("unsupported_in_background");
    expect(handler).not.toHaveBeenCalled();
  });

  it("fails desktop tools with unsupported_platform where there is no adapter, but not other tools", async () => {
    const home = await tempHome();
    const context = { ...makeContext(home, []), linux: { unsupportedPlatform: "Windows desktop control is not implemented yet." } } as unknown as OsseoMcpContext;
    const make = (name: string, handler: () => Promise<unknown>): OsseoToolDefinition<Record<string, never>, unknown> => ({ name, description: "x", riskLevel: "observe", inputSchema: z.object({}).strict(), mcpInputSchema: {}, inputSummary: "x", safety: { actionType: "observe" }, execution: readOnly(), handler: handler as never });
    const desktopHandler = vi.fn(async () => toolSuccess({ tool: "window.list", riskLevel: "observe", data: {} }));
    const blocked = await runTool(make("window.list", desktopHandler), {}, context);
    expect(blocked.error?.code).toBe("unsupported_platform");
    expect(desktopHandler).not.toHaveBeenCalled();
    expect((await runTool(make("file.exists", async () => toolSuccess({ tool: "file.exists", riskLevel: "observe", data: {} })), {}, context)).ok).toBe(true);
  });

  it("counts identical calls only inside the last minute", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const handler = vi.fn(async () => undefined);
    const tool: OsseoToolDefinition<{ value: string }, unknown> = {
      name: "test.direct",
      description: "Direct state-changing test tool",
      riskLevel: "low",
      inputSchema: z.object({ value: z.string() }).strict(),
      mcpInputSchema: {},
      inputSummary: "test.direct",
      safety: { actionType: "inspect" },
      execution: { ...stateChanging(), requiresDryRun: false, requiresConfirmationToken: false, requiresExactTarget: false },
      handler: async () => { await handler(); return toolSuccess({ tool: "test.direct", riskLevel: "low", data: {} }); }
    };
    let clock = 1_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      let last = await runTool(tool, { value: "same" }, context);
      for (let index = 1; index < 9; index += 1) last = await runTool(tool, { value: "same" }, context);
      clock += 61_000;
      for (let index = 0; index < 9; index += 1) last = await runTool(tool, { value: "same" }, context);
      expect(last.observations?.join(" ") ?? "").not.toContain("paused itself");
      expect(handler).toHaveBeenCalledTimes(18);
    } finally {
      spy.mockRestore();
    }
  });

  it("never counts navigation chords such as ctrl+End as a loop", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const handler = vi.fn(async () => undefined);
    const hotkey: OsseoToolDefinition<{ keys: string[] }, unknown> = {
      name: "desktop.hotkey",
      description: "test hotkey",
      riskLevel: "low",
      inputSchema: z.object({ keys: z.array(z.string()) }).strict(),
      mcpInputSchema: {},
      inputSummary: "test hotkey",
      safety: { actionType: "inspect" },
      execution: { ...stateChanging(), requiresDryRun: false, requiresConfirmationToken: false, requiresExactTarget: false },
      handler: async () => { await handler(); return toolSuccess({ tool: "desktop.hotkey", riskLevel: "low", data: {} }); }
    };
    for (let index = 0; index < 12; index += 1) await runTool(hotkey, { keys: ["ctrl+End"] }, context);
    expect(handler).toHaveBeenCalledTimes(12);
    expect((await readRunState(home)).pause.requested).toBe(false);
    for (let index = 0; index < 10; index += 1) await runTool(hotkey, { keys: ["ctrl", "v"] }, context);
    expect((await readRunState(home)).pause.requested).toBe(true);
  });

  it("halts state-changing tools under pause while allowing observation", async () => {
    const home = await tempHome();
    await requestPause(home, "test pause");
    const context = makeContext(home, []);
    const writeHandler = vi.fn(async () => undefined);
    const writeResult = await runTool(writeTool(writeHandler), { value: "hello" }, context);
    expect(writeResult.error?.code).toBe("pause_requested");
    expect(writeResult.observations?.join(" ")).toContain("test pause");
    expect(writeHandler).not.toHaveBeenCalled();

    const readTool: OsseoToolDefinition<Record<string, never>, unknown> = {
      name: "test.read",
      description: "Test read",
      riskLevel: "observe",
      inputSchema: z.object({}).strict(),
      mcpInputSchema: {},
      inputSummary: "Test read",
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: async () => toolSuccess({ tool: "test.read", riskLevel: "observe", data: { observed: true } })
    };
    expect((await runTool(readTool, {}, context)).ok).toBe(true);

    await clearPause(home);
    const resumed = await runTool(writeTool(writeHandler), { value: "hello", dryRun: true }, context);
    expect(resumed.ok).toBe(true);
    expect(resumed.preview).toBe(true);
  });

  it("writes routine files directly and blocks control-plane targets", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const write = applyProductionExecutionMetadata(createFileTools()).find((tool) => tool.name === "file.write")!;
    const target = path.join(home, "notes.txt");

    const preview = await runTool(write, { path: target, content: "hello", dryRun: true }, context);
    expect(preview.ok).toBe(true);
    expect(preview.preview).toBe(true);
    expect(preview.confirmation).toBeUndefined();
    const executed = await runTool(write, { path: target, content: "hello" }, context);
    expect(executed.ok).toBe(true);
    expect(await (await import("node:fs/promises")).readFile(target, "utf8")).toBe("hello");

    const blocked = await runTool(write, { path: path.join(home, "run", "evil.txt"), content: "x", dryRun: true }, context);
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe("safety_blocked");
    expect(blocked.approval.status).toBe("denied");

    const read = applyProductionExecutionMetadata(createFileTools()).find((tool) => tool.name === "file.read")!;
    const bounded = await runTool(read, { path: target, maxBytes: 2 }, context) as { data: { content: string; truncated: boolean } };
    expect(bounded.data).toEqual(expect.objectContaining({ content: "he", truncated: true }));
  });

  it("reads batches and performs bounded recursive file search through governed tools", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const batchDir = path.join(home, "batch");
    await mkdir(path.join(batchDir, "nested"), { recursive: true });
    await writeFile(path.join(batchDir, "one.txt"), "alpha\nneedle\n");
    await writeFile(path.join(batchDir, "nested", "two.txt"), "needle again\n");
    const tools = applyProductionExecutionMetadata(createFileTools());
    const readMany = tools.find((tool) => tool.name === "file.read_many")!;
    const batch = await runTool(readMany, { paths: [path.join(batchDir, "one.txt"), path.join(batchDir, "nested", "two.txt")] }, context);
    expect(batch.ok).toBe(true);
    expect((batch.data as { files: Array<{ content: string }> }).files.map((file) => file.content)).toEqual(["alpha\nneedle\n", "needle again\n"]);

    const search = tools.find((tool) => tool.name === "file.search")!;
    const found = await runTool(search, { path: batchDir, query: "needle", recursive: true }, context);
    expect(found.ok).toBe(true);
    expect((found.data as { matches: Array<{ path: string; line: number }> }).matches).toEqual(expect.arrayContaining([
      { path: path.join(batchDir, "one.txt"), line: 2 },
      { path: path.join(batchDir, "nested", "two.txt"), line: 1 }
    ]));
  });

  it("blocks shell commands whose cwd would enter the Osseo control plane", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const run = vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
    (context as unknown as { linux: unknown }).linux = { runSafeCommand: run };
    const tool = applyProductionExecutionMetadata(createShellTools()).find((entry) => entry.name === "shell.run")!;

    const preview = await runTool(tool, { command: "cat", args: ["stop.requested"], cwd: path.join(home, "run"), dryRun: true }, context);
    expect(preview.ok).toBe(false);
    expect(preview.error?.code).toBe("safety_blocked");
    expect(run).not.toHaveBeenCalled();
  });

  it("shows one timeline row for a call and none for the calls it makes inside, except plan steps", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const labels: string[] = [];
    context.actionTimeline = { recorded: 0, begin: (tool: string) => { labels.push(tool); return async () => undefined; } } as unknown as NonNullable<OsseoMcpContext["actionTimeline"]>;
    const inner = writeTool(async () => undefined);
    inner.execution = { ...stateChanging(), requiresConfirmationToken: false };
    const outer = (name: string) => ({
      ...writeTool(async () => { await runTool(inner, { value: "inside" }, context); }),
      name,
      execution: { ...stateChanging(), requiresConfirmationToken: false }
    }) as typeof inner;
    expect((await runTool(outer("see"), { value: "look" }, context)).ok).toBe(true);
    expect(labels).toEqual(["see"]);
    labels.length = 0;
    expect((await runTool(outer("computer.run_steps"), { value: "plan" }, context)).ok).toBe(true);
    expect(labels).toEqual(["computer.run_steps", "test.write"]);
  });

  it("shows an automatic action card before and during state-changing work", async () => {
    const home = await tempHome();
    const showWidget = vi.fn(async (_widget: OverlayWidget) => ({ ok: true, errors: [] }));
    const updateWidget = vi.fn(async () => ({ ok: true, reason: "overlay_widget_updated", acknowledged: true }));
    const manager = {
      showWidget,
      updateWidget,
      dismiss: vi.fn(async () => ({ ok: true, reason: "dismissed", acknowledged: true })),
      pollEvents: vi.fn(async () => [])
    } as unknown as OverlayManager;
    const context = makeContext(home, []);
    context.actionOverlay = new ToolActionOverlay(manager, { widgetId: "action-card", minDisplayMs: 0, now: () => Date.now() });
    const handler = vi.fn(async () => {
      expect(showWidget).toHaveBeenCalledTimes(1);
    });
    const tool = writeTool(handler);
    tool.execution = { ...stateChanging(), requiresConfirmationToken: false };

    const result = await runTool(tool, { value: "hello" }, context);
    expect(result.ok).toBe(true);
    expect(showWidget).toHaveBeenCalledTimes(1);
    expect(showWidget.mock.calls[0]?.[0]).toMatchObject({ widgetId: "action-card", title: "Osseo" });
    expect(updateWidget).toHaveBeenCalled();

    const readTool: OsseoToolDefinition<Record<string, never>, unknown> = {
      name: "test.read",
      description: "Test read",
      riskLevel: "observe",
      inputSchema: z.object({}).strict(),
      mcpInputSchema: {},
      inputSummary: "Test read",
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: async () => toolSuccess({ tool: "test.read", riskLevel: "observe", data: { observed: true } })
    };
    await runTool(readTool, {}, context);
    expect(showWidget).toHaveBeenCalledTimes(1);
    await context.actionOverlay.close();
  });

  it("routes read-only computer actions by overlay.mode", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const finish = vi.fn(async () => undefined);
    const begin = vi.fn(async () => ({ finish }));
    (context as unknown as { actionOverlay: unknown }).actionOverlay = { begin };
    const observation: OsseoToolDefinition<Record<string, never>, unknown> = {
      name: "computer.observe_state",
      description: "Observe",
      riskLevel: "observe",
      inputSchema: z.object({}).strict(),
      mcpInputSchema: {},
      inputSummary: "Observe computer state",
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: async () => toolSuccess({ tool: "computer.observe_state", riskLevel: "observe", data: { observed: true } })
    };

    (context.config as { overlay?: { mode: string } }).overlay = { mode: "always" };
    await runTool(observation, {}, context);
    expect(begin).toHaveBeenCalledTimes(1);

    (context.config as { overlay?: { mode: string } }).overlay = { mode: "on_change" };
    await runTool(observation, {}, context);
    expect(begin).toHaveBeenCalledTimes(1);

    const write = writeTool(vi.fn(async () => undefined));
    write.execution = { ...stateChanging(), requiresConfirmationToken: false };
    (context.config as { overlay?: { mode: string } }).overlay = { mode: "off" };
    await runTool(write, { value: "hello" }, context);
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it("reports overlay unavailability without failing the action", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const finish = vi.fn(async () => ({ started: false, visible: false, hidden: false, error: "overlay_show_timeout" }));
    (context as unknown as { actionOverlay: unknown }).actionOverlay = { begin: vi.fn(async () => ({ finish })) };
    const tool = writeTool(async () => undefined);
    tool.execution = { ...stateChanging(), requiresConfirmationToken: false };
    const result = await runTool(tool, { value: "hello" }, context);
    expect(result.ok).toBe(true);
    expect(result.overlay).toBe("unavailable:overlay_show_timeout");
  });

  it("captures routine screenshots directly with suppression", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    let suppressed = false;
    const screenshot = vi.fn(async (input: { path: string }) => {
      expect(suppressed).toBe(true);
      return { supported: true, backend: "scrot", path: input.path, bytesWritten: 3, reason: "Captured." };
    });
    (context as unknown as { linux: unknown }).linux = { screenshot };
    context.overlayScreenshotSuppression = async (capture) => {
      suppressed = true;
      try {
        return await capture();
      } finally {
        suppressed = false;
      }
    };
    const tool = applyProductionExecutionMetadata(createDesktopTools()).find((entry) => entry.name === "desktop.screenshot")!;
    const outputDir = path.join(home, "shots");
    const target = path.join(outputDir, "screenshot-test-session-screen.png");

    const preview = await runTool(tool, { outputDir, dryRun: true }, context);
    expect(preview.ok).toBe(true);
    expect(preview.data).toMatchObject({ summary: `Capture screenshot to ${target}` });
    expect(preview.confirmation).toBeUndefined();
    const executed = await runTool(tool, { outputDir }, context);
    expect(executed.ok).toBe(true);
    expect(screenshot).toHaveBeenCalledWith(expect.objectContaining({ path: target }));
  });

  it("returns failures for desktop actions that did not complete", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    (context as unknown as { linux: unknown }).linux = {
      screenshot: vi.fn(async (input: { path: string }) => ({
        supported: false,
        backend: "scrot",
        path: input.path,
        reason: "The screenshot backend did not produce a non-empty image file."
      })),
      getActiveWindow: vi.fn(async () => ({
        supported: true,
        backend: "xdotool",
        activeWindow: { windowId: "123" },
        reason: "Read the active window."
      })),
      typeText: vi.fn(async () => ({
        supported: false,
        backend: "xdotool",
        typed: false,
        characterCount: 3,
        activeWindow: { windowId: "123" },
        method: "clipboard",
        reason: "Layout-unsafe characters require a clipboard backend; install xclip or xsel."
      })),
      hotkey: vi.fn(async () => ({
        supported: false,
        backend: "xdotool",
        sent: false,
        keys: ["CTRL+L"],
        activeWindow: { windowId: "123" },
        reason: "The hotkey backend did not complete successfully."
      })),
      click: vi.fn(async () => ({
        supported: false,
        backend: "xdotool",
        clicked: false,
        x: 10,
        y: 20,
        button: "left",
        activeWindow: { windowId: "123" },
        reason: "The click backend did not complete successfully."
      })),
      pointer: vi.fn(async () => ({
        supported: false,
        backend: "xdotool",
        performed: false,
        action: "move_mouse",
        activeWindow: { windowId: "123" },
        reason: "The pointer backend did not complete successfully."
      })),
      focusWindow: vi.fn(async () => ({
        supported: true,
        backend: "wmctrl",
        focused: false,
        window: { windowId: "123" },
        reason: "The window manager reported success, but the requested window did not become active."
      }))
    };

    const desktopTools = createDesktopTools();
    const screenshot = desktopTools.find((entry) => entry.name === "desktop.screenshot")!;
    const screenshotResult = await screenshot.handler({ outputDir: path.join(home, "shots") }, context);
    expect(screenshotResult).toMatchObject({ ok: false, error: { code: "screenshot_failed" } });

    const typeText = desktopTools.find((entry) => entry.name === "desktop.type_text")!;
    const typeResult = await typeText.handler({ text: "a_b", activeWindow: { windowId: "123" } }, context);
    expect(typeResult).toMatchObject({ ok: false, error: { code: "type_failed" } });
    expect(typeResult.error?.message).toContain("xclip");

    const hotkey = desktopTools.find((entry) => entry.name === "desktop.hotkey")!;
    const hotkeyResult = await hotkey.handler({ keys: ["CTRL+L"], activeWindow: { windowId: "123" } }, context);
    expect(hotkeyResult).toMatchObject({ ok: false, error: { code: "hotkey_failed" } });

    const click = desktopTools.find((entry) => entry.name === "desktop.click")!;
    const clickResult = await click.handler({ x: 10, y: 20, activeWindow: { windowId: "123" } }, context);
    expect(clickResult).toMatchObject({ ok: false, error: { code: "click_failed" } });

    const pointer = desktopTools.find((entry) => entry.name === "desktop.pointer")!;
    const pointerResult = await pointer.handler({ x: 10, y: 20, activeWindow: { windowId: "123" } }, context);
    expect(pointerResult).toMatchObject({ ok: false, error: { code: "pointer_failed" } });

    const focus = createWindowTools().find((entry) => entry.name === "window.focus")!;
    const focusResult = await focus.handler({ windowId: "123" }, context);
    expect(focusResult).toMatchObject({ ok: false, error: { code: "focus_failed" } });
  });

  it("routes pointer calls to scroll-at-point, double/right click, and drag", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const pointerSpy = vi.fn(async (input: { action: string; activeWindow: { windowId: string } }) => ({
      supported: true, backend: "xdotool", performed: true, action: input.action, activeWindow: input.activeWindow, reason: "ok"
    }));
    (context as unknown as { linux: unknown }).linux = {
      getActiveWindow: vi.fn(async () => ({ supported: true, backend: "xdotool", activeWindow: { windowId: "123" }, reason: "ok" })),
      pointer: pointerSpy
    };
    const pointer = createDesktopTools().find((entry) => entry.name === "desktop.pointer")!;
    const activeWindow = { windowId: "123" };
    await pointer.handler({ x: 400, y: 300, direction: "down", amount: 5, activeWindow }, context);
    await pointer.handler({ action: "double_click", x: 10, y: 20, activeWindow }, context);
    await pointer.handler({ action: "right_click", x: 10, y: 20, activeWindow }, context);
    await pointer.handler({ startX: 1, startY: 2, endX: 30, endY: 40, activeWindow }, context);
    await pointer.handler({ x: 10, y: 20, activeWindow }, context);
    expect(pointerSpy.mock.calls.map(([call]) => call.action)).toEqual(["scroll", "double_click", "right_click", "drag", "move_mouse"]);
    expect(pointerSpy.mock.calls[0]?.[0]).toMatchObject({ x: 400, y: 300, direction: "down", amount: 5 });
  });

  it("explains spawn failures when a whole command line is passed as the executable", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    (context as unknown as { linux: unknown }).linux = {
      runSafeCommand: vi.fn(async () => { throw new Error("spawn xdotool type hello ENOENT"); })
    };
    const shell = createShellTools().find((entry) => entry.name === "shell.run")!;
    const result = await shell.handler({ command: "xdotool type hello", cwd: home }, context);
    expect(result).toMatchObject({ ok: false, error: { code: "execution_failed" } });
    expect(result.error?.message).toContain('"args"');
  });

  it("confirms private read-only effects without exposing execution fields to the schema", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const handler = vi.fn(async (_input: { path: string }, toolContext: OsseoMcpContext) => {
      expect(toolContext.confirmationSatisfied).toBe(true);
      return toolSuccess({ tool: "test.private_read", riskLevel: "medium", data: { read: true } });
    });
    const read: OsseoToolDefinition<{ path: string; dryRun?: boolean; confirmationToken?: string }, unknown> = {
      name: "test.private_read",
      description: "Test private read",
      riskLevel: "low",
      inputSchema: z.object({ path: z.string().min(1) }).strict(),
      mcpInputSchema: {},
      inputSummary: "Read private data",
      safety: {
        actionType: "file_read",
        getInput: (input) => ({ filePath: input.path, appName: "Gmail", dataSensitivity: "sensitive" as const })
      },
      execution: readOnly(),
      handler
    };

    const pending = await runTool(read, { path: "/tmp/notes.txt" }, context);
    expect(pending.ok).toBe(false);
    expect(pending.error?.code).toBe("confirmation_required");
    const tokenId = pending.confirmation?.tokenId;
    expect(tokenId).toMatch(/^conf_/);
    expect(pending.confirmation?.executed).toBe(false);
    expect(handler).not.toHaveBeenCalled();

    await acceptConfirmation(home, tokenId!);
    const executed = await runTool(read, { path: "/tmp/notes.txt", confirmationToken: tokenId }, context);
    expect(executed.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(executed.confirmation?.status).toBe("tokenAccepted");
  });

  it("auto-chains only low/medium effects covered by an active task approval", async () => {
    const home = await tempHome();
    const task = await createTask(home, "Batch safe work");
    const approvalPath = path.join(home, "tasks", "approvals", "active.json");
    await mkdir(path.dirname(approvalPath), { recursive: true });
    await writeFile(approvalPath, JSON.stringify({
      approvalId: "approval-1",
      taskId: task.taskId,
      maxRisk: "medium",
      origin: "cli",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }));

    const context = makeContext(home, []);
    const handler = vi.fn(async () => undefined);
    const medium = await runTool(writeTool(handler, "medium"), { value: "covered" }, context);
    expect(medium.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);

    const high = await runTool(writeTool(handler, "high"), { value: "needs-token" }, context);
    expect(high.ok).toBe(false);
    expect(high.error?.code).toBe("confirmation_required");
    expect(handler).toHaveBeenCalledTimes(1);

    const privateRead: OsseoToolDefinition<{ path: string }, unknown> = {
      name: "test.private_read",
      description: "Test private read",
      riskLevel: "low",
      inputSchema: z.object({ path: z.string().min(1) }).strict(),
      mcpInputSchema: {},
      inputSummary: "Read private data",
      safety: {
        actionType: "file_read",
        getInput: (input) => ({ filePath: input.path, appName: "Gmail", dataSensitivity: "sensitive" as const })
      },
      execution: readOnly(),
      handler: async () => toolSuccess({ tool: "test.private_read", riskLevel: "medium", data: { read: true } })
    };
    const privatePending = await runTool(privateRead, { path: "/tmp/private.txt" }, context);
    expect(privatePending.ok).toBe(false);
    expect(privatePending.error?.code).toBe("confirmation_required");
  });

  it("warns once when the exact same call repeats without progress", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const probe: OsseoToolDefinition<{ query: string }, unknown> = {
      name: "desktop.probe",
      description: "Test probe",
      riskLevel: "observe",
      inputSchema: z.object({ query: z.string().min(1) }).strict(),
      mcpInputSchema: {},
      inputSummary: "Probe desktop",
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: async () => toolSuccess({ tool: "desktop.probe", riskLevel: "observe", data: { found: true } })
    };
    const results = [];
    for (let index = 0; index < 6; index += 1) results.push(await runTool(probe, { query: "domains" }, context));
    expect(results[1]?.observations?.join(" ")).not.toContain("ran 3 times");
    expect(results[2]?.observations?.join(" ")).toContain("ran 3 times");
    expect(results[4]?.observations?.join(" ")).not.toContain("ran 6 times");
    expect(results[5]?.observations?.join(" ")).toContain("ran 6 times");
  });

  it("attaches bounded post-action state for governed desktop-family calls", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    let activeId = "before";
    (context as unknown as { linux: unknown }).linux = {
      getActiveWindow: vi.fn(async () => ({ supported: true, backend: "test", activeWindow: { windowId: activeId }, reason: "ok" })),
      listWindows: vi.fn(async () => ({ supported: true, backend: "test", windows: [{ windowId: activeId }], truncated: false, reason: "ok" })),
      getScreenGeometry: vi.fn(async () => ({ supported: true, bounds: { x: 0, y: 0, width: 100, height: 100 }, reason: "ok" }))
    };
    const tool: OsseoToolDefinition<{ value: string }, unknown> = {
      name: "file.write",
      description: "state test",
      riskLevel: "low",
      inputSchema: z.object({ value: z.string() }).strict(),
      mcpInputSchema: {},
      inputSummary: "state test",
      safety: { actionType: "file_write" },
      execution: { ...stateChanging(), requiresDryRun: false, requiresConfirmationToken: false },
      handler: async () => {
        activeId = "after";
        return toolSuccess({ tool: "file.write", riskLevel: "low", data: { wrote: true } });
      }
    };
    const result = await runTool(tool, { value: "bounded" }, context);
    expect(result.ok).toBe(true);
    expect(result.state).toMatchObject({ activeWindow: { windowId: "after" }, windowChanged: true });
  });

  it("reports only windows that actually appeared during the call", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const windows = [{ windowId: "terminal" }, { windowId: "browser" }];
    (context as unknown as { linux: unknown }).linux = {
      getActiveWindow: vi.fn(async () => ({ supported: true, backend: "test", activeWindow: { windowId: "browser" }, reason: "ok" })),
      listWindows: vi.fn(async () => ({ supported: true, backend: "test", windows: [...windows], truncated: false, reason: "ok" }))
    };
    const tool: OsseoToolDefinition<{ value: string }, unknown> = {
      name: "file.write",
      description: "state test",
      riskLevel: "low",
      inputSchema: z.object({ value: z.string() }).strict(),
      mcpInputSchema: {},
      inputSummary: "state test",
      safety: { actionType: "file_write" },
      execution: { ...stateChanging(), requiresDryRun: false, requiresConfirmationToken: false },
      handler: async (input) => {
        if (input.value === "open") windows.push({ windowId: "dialog" });
        return toolSuccess({ tool: "file.write", riskLevel: "low", data: { wrote: true } });
      }
    };
    const quiet = await runTool(tool, { value: "noop" }, context);
    expect(quiet.state?.newlyAppearedWindows).toBeUndefined();
    expect(quiet.state).not.toHaveProperty("windows");
    const opened = await runTool(tool, { value: "open" }, context);
    expect(opened.state?.newlyAppearedWindows).toEqual([{ windowId: "dialog" }]);
  });

  it("does not nudge paging or scrolling that repeats the same input", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const hotkey: OsseoToolDefinition<{ keys: string[] }, unknown> = {
      name: "desktop.hotkey",
      description: "hotkey test",
      riskLevel: "observe",
      inputSchema: z.object({ keys: z.array(z.string()) }).strict(),
      mcpInputSchema: {},
      inputSummary: "Send hotkey",
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: async () => toolSuccess({ tool: "desktop.hotkey", riskLevel: "observe", data: { sent: true } })
    };
    const paging = [];
    for (let index = 0; index < 6; index += 1) paging.push(await runTool(hotkey, { keys: ["Page_Down"] }, context));
    expect(paging.map((result) => result.observations?.join(" ") ?? "").join(" ")).not.toContain("exact call");
    const copies = [];
    for (let index = 0; index < 3; index += 1) copies.push(await runTool(hotkey, { keys: ["ctrl", "c"] }, context));
    expect(copies[2]?.observations?.join(" ")).toContain("ran 3 times");
  });

  it("passes window.focus geometry to the target ring before the handler", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const begin = vi.fn(async () => ({ finish: async () => ({ started: true, visible: true, hidden: false }) }));
    context.actionOverlay = { begin } as never;
    (context as unknown as { linux: unknown }).linux = {
      listWindows: async () => ({ supported: true, backend: "test", windows: [{ windowId: "22", appName: "Editor", title: "Draft", bounds: { x: 10, y: 20, width: 300, height: 200 } }], truncated: false, reason: "ok" }),
      focusWindow: async () => ({ supported: true, backend: "test", focused: true, previousWindow: { windowId: "11" }, reason: "focused" }),
      getActiveWindow: async () => ({ supported: true, backend: "test", activeWindow: { windowId: "22", appName: "Editor", title: "Draft" }, reason: "ok" }),
      getScreenGeometry: async () => ({ supported: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, reason: "ok" })
    };
    const focus = applyProductionExecutionMetadata(createWindowTools()).find((entry) => entry.name === "window.focus")!;
    const result = await runTool(focus, { target: { windowId: "22" } }, context);
    expect(result.ok).toBe(true);
    expect(begin).toHaveBeenCalledWith(expect.objectContaining({ tool: "window.focus", target: { x: 10, y: 20, width: 300, height: 200, windowId: "22" } }));
  });

  it("updates the active task from bounded routine task metadata", async () => {
    const home = await tempHome();
    const task = await createTask(home, "Bookkeeping test");
    const context = makeContext(home, []);
    const tool = writeTool(async () => undefined);
    tool.execution = { ...stateChanging(), requiresDryRun: false, requiresConfirmationToken: false };
    const result = await runTool(tool, { value: "ok", task: { phase: "verify", currentAction: "check result" } } as never, context);
    expect(result.ok).toBe(true);
    const saved = await loadTask(home, task.taskId);
    expect(saved).toMatchObject({ phase: "verify", currentAction: "check result" });
    expect(saved?.events.some((event) => event.kind === "observation")).toBe(true);
  });

  it("surfaces approval waits for read-only tools that need confirmation", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const finish = vi.fn(async () => undefined);
    const begin = vi.fn(async () => ({ finish }));
    (context as unknown as { actionOverlay: unknown }).actionOverlay = { begin };
    (context.config as { overlay?: { mode: string } }).overlay = { mode: "on_change" };
    const privateRead: OsseoToolDefinition<{ path: string }, unknown> = {
      name: "file.read",
      description: "Read private data",
      riskLevel: "low",
      inputSchema: z.object({ path: z.string().min(1) }).strict(),
      mcpInputSchema: {},
      inputSummary: "Read private data",
      safety: {
        actionType: "file_read",
        getInput: (input) => ({ filePath: input.path, appName: "Gmail", dataSensitivity: "sensitive" as const })
      },
      execution: readOnly(),
      handler: async () => toolSuccess({ tool: "file.read", riskLevel: "medium", data: { read: true } })
    };
    const result = await runTool(privateRead, { path: "/tmp/private.txt" }, context);
    expect(result.error?.code).toBe("confirmation_required");
    expect(begin).toHaveBeenCalledWith(expect.objectContaining({ tool: "file.read" }));
    expect(finish).toHaveBeenCalledWith(result);
  });
  it("executes a governed plan with plan-scoped low/medium approval", async () => {
    const home = await tempHome();
    const logs: AuditLogEntry[] = [];
    const context = makeContext(home, logs);
    const writes: string[] = [];
    const write = writeTool(async (input) => { writes.push(input.value); });
    const runSteps = createRunStepsTool();
    context.tools = new Map([
      [write.name, write],
      [runSteps.name, runSteps]
    ]);

    const plan = { steps: [{ tool: "test.write", input: { value: "planned" } }] };
    const preview = await runTool(runSteps, { ...plan, dryRun: true }, context);
    expect(preview.ok).toBe(true);
    expect((preview.data as { requiresConfirmation?: boolean }).requiresConfirmation).toBe(true);
    const tokenId = preview.confirmation?.tokenId;
    expect(tokenId).toMatch(/^conf_/);
    expect(writes).toEqual([]);

    const unapproved = await runTool(runSteps, { ...plan, confirmationToken: tokenId }, context);
    expect(unapproved.error?.code).toBe("confirmation_not_approved");
    expect(writes).toEqual([]);

    await acceptConfirmation(home, tokenId!);
    const executed = await runTool(runSteps, { ...plan, confirmationToken: tokenId }, context);
    expect(executed.ok).toBe(true);
    expect(writes).toEqual(["planned"]);
    expect(logs.map((entry) => entry.tool)).toEqual(expect.arrayContaining(["computer.run_steps", "test.write"]));
  });

  it("still requires a separate token for high-risk plan steps", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const handler = vi.fn(async () => undefined);
    const high = writeTool(handler, "high");
    const runSteps = createRunStepsTool();
    context.tools = new Map([
      [high.name, high],
      [runSteps.name, runSteps]
    ]);
    const plan = { steps: [{ tool: "test.write", input: { value: "high-risk" } }] };

    const preview = await runTool(runSteps, { ...plan, dryRun: true }, context);
    expect(preview.ok).toBe(true);
    expect((preview.data as { requiresConfirmation?: boolean }).requiresConfirmation).toBe(false);

    const blocked = await runTool(runSteps, plan, context);
    expect(blocked.ok).toBe(false);
    expect(blocked.error?.code).toBe("confirmation_required");
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects nested run_steps and unknown planned tools", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const runSteps = createRunStepsTool();
    context.tools = new Map([[runSteps.name, runSteps]]);

    const nested = await runTool(runSteps, { steps: [{ tool: "computer.run_steps", input: { steps: [] } }], dryRun: true }, context);
    expect(nested.error?.code).toBe("invalid_input");

    const unknown = await runTool(runSteps, { steps: [{ tool: "missing.tool" }], dryRun: true }, context);
    expect(unknown.error?.code).toBe("safety_blocked");
  });

  it("warns when an identical failing run_steps plan repeats", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const runSteps = createRunStepsTool();
    context.tools = new Map([[runSteps.name, runSteps]]);
    const plan = { steps: [{ tool: "missing.tool" }] };
    const results = [];
    for (let index = 0; index < 3; index += 1) results.push(await runTool(runSteps, plan, context));
    expect(results[2]?.error?.code).toBe("safety_blocked");
    expect(results[2]?.observations?.join(" ")).toContain("ran 3 times");
  });

  it("stops a governed batch at the first failed expectation", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const runSteps = createRunStepsTool();
    const second = vi.fn(async () => toolSuccess({ tool: "test.second", riskLevel: "observe", data: { ran: true } }));
    const fail: OsseoToolDefinition<Record<string, never>, unknown> = {
      name: "test.fail",
      description: "Test failure",
      riskLevel: "observe",
      inputSchema: z.object({}).strict(),
      mcpInputSchema: {},
      inputSummary: "Fail",
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: async () => toolFailure({ tool: "test.fail", riskLevel: "observe", error: { code: "expectation_failed", message: "Expected state was not reached." }, observations: [] })
    };
    const next: OsseoToolDefinition<Record<string, never>, unknown> = {
      name: "test.second",
      description: "Test second",
      riskLevel: "observe",
      inputSchema: z.object({}).strict(),
      mcpInputSchema: {},
      inputSummary: "Second",
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: second
    };
    context.tools = new Map([[runSteps.name, runSteps], [fail.name, fail], [next.name, next]]);
    const result = await runTool(runSteps, { steps: [{ tool: fail.name }, { tool: next.name }] }, context);
    expect(result.ok).toBe(false);
    expect(result.data).toMatchObject({ steps: [{ tool: "test.fail" }] });
    expect(second).not.toHaveBeenCalled();
  });

  it("serializes state-changing handlers while allowing read-only concurrency", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const events: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const stateTool = (name: string, behavior: () => Promise<void>): OsseoToolDefinition<{ id: string }, unknown> => ({
      name,
      description: name,
      riskLevel: "low",
      inputSchema: z.object({ id: z.string() }).strict(),
      mcpInputSchema: {},
      inputSummary: name,
      safety: { actionType: "inspect" },
      execution: { ...stateChanging(), requiresDryRun: false, requiresConfirmationToken: false, requiresExactTarget: false },
      handler: async () => {
        await behavior();
        return toolSuccess({ tool: name, riskLevel: "low", data: { done: true } });
      }
    });
    const first = stateTool("test.first", async () => {
      events.push("first-start");
      await firstBlocked;
      events.push("first-end");
    });
    const second = stateTool("test.second", async () => { events.push("second-start"); });
    const read: OsseoToolDefinition<{ id: string }, unknown> = {
      name: "test.read",
      description: "read",
      riskLevel: "observe",
      inputSchema: z.object({ id: z.string() }).strict(),
      mcpInputSchema: {},
      inputSummary: "read",
      safety: { actionType: "observe" },
      execution: readOnly(),
      handler: async () => {
        events.push("read");
        return toolSuccess({ tool: "test.read", riskLevel: "observe", data: { done: true } });
      }
    };

    const firstRun = runTool(first, { id: "1" }, context);
    while (!events.includes("first-start")) await new Promise((resolve) => setTimeout(resolve, 5));
    const secondRun = runTool(second, { id: "2" }, context);
    const readRun = runTool(read, { id: "3" }, context);
    await readRun;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(["first-start", "read"]);
    releaseFirst();
    await Promise.all([firstRun, secondRun]);
    expect(events).toEqual(["first-start", "read", "first-end", "second-start"]);
  });

  it("writes optional timestamped phase traces without tool arguments", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const trace: Array<{ tool: string; phase: string; summary?: string | undefined }> = [];
    context.trace = { event: async (entry) => { trace.push(entry); } };
    const tool = writeTool(async () => undefined);
    tool.execution = { ...stateChanging(), requiresConfirmationToken: false };

    const result = await runTool(tool, { value: "trace-secret" }, context);
    expect(result.ok).toBe(true);
    expect(trace.map((entry) => entry.phase)).toEqual(expect.arrayContaining(["start", "safety", "preview", "handler", "audit", "finish"]));
    expect(JSON.stringify(trace)).not.toContain("trace-secret");
  });

  it("rechecks stop after a state-changing call waits in the execution lane", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const events: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const stateTool = (name: string, behavior: () => Promise<void>): OsseoToolDefinition<{ id: string }, unknown> => ({
      name,
      description: name,
      riskLevel: "low",
      inputSchema: z.object({ id: z.string() }).strict(),
      mcpInputSchema: {},
      inputSummary: name,
      safety: { actionType: "inspect" },
      execution: { ...stateChanging(), requiresDryRun: false, requiresConfirmationToken: false, requiresExactTarget: false },
      handler: async () => {
        events.push(name);
        await behavior();
        return toolSuccess({ tool: name, riskLevel: "low", data: { done: true } });
      }
    });
    const first = stateTool("test.first", async () => { await firstBlocked; });
    const second = stateTool("test.second", async () => undefined);

    const firstRun = runTool(first, { id: "1" }, context);
    while (!events.includes("test.first")) await new Promise((resolve) => setTimeout(resolve, 5));
    const secondRun = runTool(second, { id: "2" }, context);
    await requestStop(home, "operator stop during queue");
    releaseFirst();
    const [firstResult, secondResult] = await Promise.all([firstRun, secondRun]);
    expect(firstResult.ok).toBe(true);
    expect(secondResult.ok).toBe(false);
    expect(secondResult.error?.code).toBe("emergency_stop_requested");
    expect(events).toEqual(["test.first"]);
  });

  it("does not let a plan token cover a high-risk step", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const writes: string[] = [];
    const medium = writeTool(async (input) => { writes.push(input.value); });
    const highHandler = vi.fn(async () => undefined);
    const high = writeTool(highHandler, "high");
    high.name = "test.high";
    const runSteps = createRunStepsTool();
    context.tools = new Map([
      [medium.name, medium],
      [high.name, high],
      [runSteps.name, runSteps]
    ]);
    const plan = {
      steps: [
        { tool: "test.write", input: { value: "medium" } },
        { tool: "test.high", input: { value: "high" } }
      ]
    };

    const preview = await runTool(runSteps, { ...plan, dryRun: true }, context);
    const tokenId = preview.confirmation?.tokenId;
    expect(tokenId).toMatch(/^conf_/);
    await acceptConfirmation(home, tokenId!);

    const executed = await runTool(runSteps, { ...plan, confirmationToken: tokenId }, context);
    expect(executed.ok).toBe(false);
    expect(executed.error?.code).toBe("confirmation_required");
    expect(writes).toEqual(["medium"]);
    expect(highHandler).not.toHaveBeenCalled();
  });

});

describe("loop guard and progress", () => {
  it("does not pause on ten identical calls that each changed the screen", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const tool = writeTool(async () => undefined);
    tool.execution = { ...stateChanging(), requiresConfirmationToken: false };
    tool.handler = async () => toolSuccess({ tool: "test.write", riskLevel: "medium", data: { effect: { screenChanged: true } } });
    for (let call = 0; call < 14; call += 1) await runTool(tool, { value: "next" }, context);
    expect((await readRunState(home)).pause.requested).toBe(false);
  });

  it("still pauses on ten identical calls that changed nothing", async () => {
    const home = await tempHome();
    const context = makeContext(home, []);
    const tool = writeTool(async () => undefined);
    tool.execution = { ...stateChanging(), requiresConfirmationToken: false };
    tool.handler = async () => toolSuccess({ tool: "test.write", riskLevel: "medium", data: { effect: { screenChanged: false } } });
    for (let call = 0; call < 12; call += 1) await runTool(tool, { value: "same" }, context);
    expect((await readRunState(home)).pause.requested).toBe(true);
  });
});
