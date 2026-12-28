import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";

/**
 * Per-call client interaction channels (MCP progress notifications and elicitation), kept out of
 * the tool signatures. `createServer` builds these from the request's `extra` and puts them on a
 * per-call copy of the ToolContext; tools reach them through the helpers below, which no-op when
 * the client didn't ask for progress or doesn't support elicitation. Direct/test contexts that
 * omit them keep working unchanged.
 */

/** Reports one phase boundary of a long-running tool. Fire-and-forget: never throws, never awaited. */
export type ProgressReporter = (update: {
  progress: number;
  total?: number;
  message: string;
}) => void;

/**
 * "unsupported" means the client declared no elicitation capability (e.g. Codex CLI) or the
 * request failed — callers must fall back to their normal non-interactive behaviour rather than
 * treating it as a decline.
 */
export type ElicitDecision = "unsupported" | "accept" | "decline" | "cancel";

/** Asks the user a single yes/no question. Returns "unsupported" when the client can't ask. */
export type ConfirmElicitor = (request: {
  message: string;
  /** Property name of the boolean field in the requested schema. */
  field: string;
  fieldTitle: string;
  fieldDescription: string;
}) => Promise<ElicitDecision>;

export interface InteractionContext {
  onProgress?: ProgressReporter;
  confirmWithUser?: ConfirmElicitor;
  /** Aborts when the client cancels the call; nobody receives the result after that. */
  signal?: AbortSignal;
}

const KEEP_ALIVE_MS = 15_000;

/** The progress channel of one in-flight call. It must be stopped when the call ends. */
export interface CallProgress {
  report: ProgressReporter;
  stop: () => void;
}

/**
 * MCP progress is opt-in: without a progressToken from the client this returns undefined and every
 * reportProgress call is a no-op.
 *
 * Claude Code kills calls that stay silent for 30 minutes, which a player build or a wait for another
 * agent can do legitimately, so the last update is repeated while nothing new happens.
 */
export function createProgressReporter(
  extra: Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, "_meta" | "sendNotification" | "signal">
): CallProgress | undefined {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  let last: Parameters<ProgressReporter>[0] = { progress: 0, message: "working…" };
  let sent = Number.NEGATIVE_INFINITY;
  const report: ProgressReporter = (update) => {
    last = update;
    if (extra.signal.aborted) return;
    // The protocol requires every value to be higher than the one before it.
    sent = update.progress > sent ? update.progress : sent + 0.001;
    void extra
      .sendNotification({ method: "notifications/progress", params: { progressToken, ...update, progress: sent } })
      .catch(() => {
        // A dropped progress notification must never fail the tool call itself.
      });
  };
  const keepAlive = setInterval(() => report(last), KEEP_ALIVE_MS);
  keepAlive.unref();
  return { report, stop: () => clearInterval(keepAlive) };
}

export function reportProgress(
  ctx: InteractionContext,
  progress: number,
  total: number | undefined,
  message: string
): void {
  ctx.onProgress?.({ progress, ...(total !== undefined ? { total } : {}), message });
}

/**
 * Context for a nested tool call whose progress messages should flow through the parent's own
 * counter. Progress must increase monotonically per token, so a composite tool cannot just hand
 * its context down and let each sub-tool restart its numbering at 1.
 */
export function withRelayedProgress<T extends InteractionContext>(
  ctx: T,
  relay: (message: string) => void
): T {
  if (!ctx.onProgress) return ctx;
  return { ...ctx, onProgress: (update) => relay(update.message) };
}

export async function confirmWithUser(
  ctx: InteractionContext,
  request: Parameters<ConfirmElicitor>[0]
): Promise<ElicitDecision> {
  if (!ctx.confirmWithUser) return "unsupported";
  return ctx.confirmWithUser(request);
}
