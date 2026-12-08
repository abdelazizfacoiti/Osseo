import type { OsseoMcpContext } from "./context.js";

/** The scope `see` views belong to: the session, or one lane of it (`context.sessionId` is lane-specific there). */
export function viewScope(context: Pick<OsseoMcpContext, "sessionId">): string {
  return context.sessionId ?? "";
}
