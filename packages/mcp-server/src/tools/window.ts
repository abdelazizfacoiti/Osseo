import { toolFailure, toolSuccess, evaluateSafety, type WindowListResult, type WindowFocusResult, type ToolResult } from "@osseo/core";
import { blockedMessage, DESKTOP_BLOCKED_CODE } from "../desktop-block.js";
import { z } from "zod";
import type { OsseoMcpContext } from "../context.js";
import type { OsseoToolDefinition, AnyOsseoToolDefinition } from "../tool-runner.js";
import { safetyContext } from "../context.js";
import { personScreenRefusal } from "../person-screen.js";

const listInput = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  includeTitles: z.boolean().optional()
}).strict();

const focusInput = z.object({
  windowId: z.string().trim().min(1).max(200).optional(),
  appName: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().min(1).max(500).optional(),
  pid: z.number().int().min(1).optional(),
  target: z.object({
    windowId: z.string().trim().min(1).max(200).optional(),
    appName: z.string().trim().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(500).optional(),
    pid: z.number().int().min(1).optional()
  }).strict().optional(),
  dryRun: z.boolean().optional(),
  confirmationToken: z.string().trim().min(8).max(120).optional()
}).strict().superRefine((input, ctx) => {
  if (input.windowId === undefined && input.appName === undefined && input.title === undefined && input.pid === undefined && input.target === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Must specify at least one of windowId, appName, title, or pid." });
  }
});

function safetyCheck(tool: string, context: OsseoMcpContext, appName?: string) {
  return evaluateSafety(
    { tool, actionType: "inspect", strategy: "gui_control", ...(appName === undefined ? {} : { appName }) },
    context.policy,
    safetyContext(context)
  );
}

function failure(tool: string, safety: ReturnType<typeof evaluateSafety>): ToolResult<never> {
  return toolFailure({
    tool,
    riskLevel: safety.riskLevel,
    approval: safety.approval,
    error: { code: safety.blocked ? "safety_blocked" : "approval_required", message: safety.blocked ? "Blocked by safety engine." : "Requires approval.", details: safety },
    observations: safety.reasons
  });
}

export function createWindowTools(): AnyOsseoToolDefinition<OsseoMcpContext>[] {
  const list: OsseoToolDefinition<z.infer<typeof listInput>, WindowListResult, OsseoMcpContext> = {
    name: "window.list",
    description: "Lists visible windows.",
    riskLevel: "low",
    inputSchema: listInput,
    mcpInputSchema: { type: "object", properties: { limit: { type: "integer" }, includeTitles: { type: "boolean" } }, additionalProperties: false },
    inputSummary: "List windows",
    safety: { actionType: "observe" },
    async handler(input, context) {
      const safety = safetyCheck("window.list", context);
      if (!safety.allowed) return failure("window.list", safety);
      try {
        const data = await context.linux.listWindows({ limit: input.limit ?? 20, includeTitles: input.includeTitles ?? true });
        const blocked = data.supported === false ? blockedMessage(data.reason) : undefined;
        if (blocked !== undefined) return toolFailure({ tool: "window.list", riskLevel: "low", error: { code: DESKTOP_BLOCKED_CODE, message: blocked } });
        return toolSuccess({ tool: "window.list", riskLevel: "low", data, observations: ["Listed windows."] });
      } catch (e) {
        return toolFailure({ tool: "window.list", riskLevel: "low", error: { code: "list_failed", message: e instanceof Error ? e.message : "List failed" } });
      }
    }
  };

  const focus: OsseoToolDefinition<z.infer<typeof focusInput>, WindowFocusResult, OsseoMcpContext> = {
    name: "window.focus",
    description: "Focuses a window by ID, app name, title, or PID.",
    riskLevel: "medium",
    inputSchema: focusInput,
    mcpInputSchema: {
      type: "object",
      properties: { windowId: { type: "string" }, appName: { type: "string" }, title: { type: "string" }, pid: { type: "integer" }, target: { type: "object", properties: { windowId: { type: "string" }, appName: { type: "string" }, title: { type: "string" }, pid: { type: "integer" } }, additionalProperties: false }, dryRun: { type: "boolean" }, confirmationToken: { type: "string", minLength: 8, maxLength: 120 } },
      additionalProperties: false
    },
    inputSummary: "Focus window",
    auditInputSummary: (i) => `Focus window ${i.target?.windowId ?? i.target?.appName ?? i.target?.title ?? String(i.target?.pid ?? i.windowId ?? i.appName ?? i.title ?? i.pid ?? "unknown")}.`,
    safety: { actionType: "window_action", getInput: (i) => ({ appName: i.target?.appName ?? i.appName }) },
    preview: {
      isDryRun: (i) => i.dryRun === true,
      resolveEffect: (i, context) => {
        const safety = safetyCheck("window.focus", context, i.appName);
        const selected = i.target ?? { ...(i.windowId === undefined ? {} : { windowId: i.windowId }), ...(i.appName === undefined ? {} : { appName: i.appName }), ...(i.title === undefined ? {} : { title: i.title }), ...(i.pid === undefined ? {} : { pid: i.pid }) };
        const target = selected.windowId ?? selected.appName ?? selected.title ?? String(selected.pid ?? "unknown");
        return {
          summary: `Focus window ${target}.`,
          targetFingerprint: `window:${target}`,
          riskLevel: safety.riskLevel === "observe" ? "medium" : safety.riskLevel,
          approval: safety.approval,
          blocked: safety.blocked,
          reasons: safety.reasons,
          data: { windowId: selected.windowId ?? null, appName: selected.appName ?? null, title: selected.title ?? null, pid: selected.pid ?? null }
        };
      }
    },
    async handler(input, context) {
      const safety = safetyCheck("window.focus", context, input.target?.appName ?? input.appName);
      if (!safety.allowed) return failure("window.focus", safety);
      try {
        const selected = {
          ...(((input.target?.windowId ?? input.windowId) === undefined) ? {} : { windowId: input.target?.windowId ?? input.windowId }),
          ...(((input.target?.appName ?? input.appName) === undefined) ? {} : { appName: input.target?.appName ?? input.appName }),
          ...(((input.target?.title ?? input.title) === undefined) ? {} : { title: input.target?.title ?? input.title }),
          ...(((input.target?.pid ?? input.pid) === undefined) ? {} : { pid: input.target?.pid ?? input.pid })
        } as { windowId?: string; appName?: string; title?: string; pid?: number };
        const data = await context.linux.focusWindow(selected);
        if (data.supported !== true || data.focused !== true) {
          // In background, a window of the person's screen is out of reach by design: say so, not "focus failed".
          const theirs = await personScreenRefusal(context, "window.focus", selected.windowId);
          if (theirs !== undefined) return theirs as ToolResult<WindowFocusResult>;
          return toolFailure({
            tool: "window.focus",
            riskLevel: "medium",
            error: {
              code: "focus_failed",
              message: data.reason,
              details: { backend: data.backend, supported: data.supported }
            },
            observations: [data.reason]
          });
        }
        return toolSuccess({ tool: "window.focus", riskLevel: "medium", data, observations: ["Focused window."] });
      } catch (e) {
        return toolFailure({ tool: "window.focus", riskLevel: "medium", error: { code: "focus_failed", message: e instanceof Error ? e.message : "Focus failed" } });
      }
    }
  };

  return [list, focus];
}
