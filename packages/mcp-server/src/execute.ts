import { ToolEnvelope, err } from "@uvibe/core";
import { markBrainDirty } from "@uvibe/project-brain";
import {
  ProjectWriteLockError,
  type ProjectWriteLockOptions,
  appendAction,
  createSnapshot,
  gateTool,
  loadConfig,
  withProjectWriteLock,
} from "@uvibe/safety";
import { needsProjectLock } from "./annotations.js";
import { reportProgress } from "./interaction.js";
import { AnyToolDef, ToolContext } from "./registry.js";

/**
 * Execute a tool with the full safety contract applied. Write tools are gated by safetyMode /
 * per-target flags, optionally snapshotted, and recorded to the action log. They and the tools that
 * disturb the shared Editor run one at a time per project; everything else (and everything in mock
 * mode) runs directly. This is the single execution path shared by the MCP request handler and
 * unity_batch, so gating/logging can never be bypassed by composing tools.
 */
export async function executeTool(
  tool: AnyToolDef,
  args: Record<string, unknown>,
  ctx: ToolContext,
  options: { writeLock?: ProjectWriteLockOptions } = {}
): Promise<ToolEnvelope<unknown>> {
  if (ctx.configMockMode) return tool.run(args as never, ctx);
  const run = (): Promise<ToolEnvelope<unknown>> =>
    tool.write ? runGatedWrite(tool, args, ctx) : tool.run(args as never, ctx);
  const env = needsProjectLock(tool)
    ? await holdingProject(ctx, tool.name, run, options.writeLock)
    : await run();
  // After the lock is released: the map has its own lock, which a refresh can hold for seconds.
  if (tool.write && env.ok && shouldInvalidateKnowledge(tool, args, env.data)) {
    await safeMarkKnowledgeDirty(ctx.projectPath, describeKnowledgeChange(tool, args));
  }
  return env;
}

/** Run `operation` while no other call, in this server or another, changes the project or its Editor. */
export async function holdingProject(
  ctx: ToolContext,
  name: string,
  operation: () => Promise<ToolEnvelope<unknown>>,
  options: ProjectWriteLockOptions = {}
): Promise<ToolEnvelope<unknown>> {
  let waited = false;
  const waiting = setTimeout(() => {
    waited = true;
    reportProgress(ctx, 0, undefined, "waiting for another operation on this project to finish…");
  }, 1_000);
  try {
    return await withProjectWriteLock(
      ctx.projectPath,
      () => {
        clearTimeout(waiting);
        if (waited) reportProgress(ctx, 0, undefined, `running ${name}…`);
        return operation();
      },
      { operation: name, signal: ctx.signal, ...options }
    );
  } catch (error) {
    if (!(error instanceof ProjectWriteLockError)) throw error;
    return lockError(error, ctx);
  } finally {
    clearTimeout(waiting);
  }
}

export function lockError(error: ProjectWriteLockError, ctx: ToolContext): ToolEnvelope<never> {
  return err(
    error.kind === "timeout" ? "PROJECT_BUSY" : "INTERNAL_ERROR",
    error.message,
    { source: ctx.bridge.source },
    error.holder ? { holder: error.holder } : undefined
  );
}

async function runGatedWrite(
  tool: AnyToolDef,
  parsed: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolEnvelope<unknown>> {
  const config = await loadConfig(ctx.projectPath);
  const decision = gateTool(config, tool.name, tool.writeTarget);
  if (!decision.allowed) {
    const blocked = err(decision.errorCode ?? "SAFETY_MODE_BLOCKED", decision.reason, {
      source: ctx.bridge.source,
    });
    await safeAppend(ctx.projectPath, {
      timestamp: Date.now(),
      tool: tool.name,
      args: parsed,
      result: "blocked",
      errorCode: blocked.error.code,
    });
    return blocked;
  }

  // Best-effort snapshot of the scene file before a save, when autoSnapshot is on.
  let snapshotId: string | undefined;
  if (config.autoSnapshot && tool.name === "unity_save_scene" && typeof parsed.scenePath === "string") {
    try {
      const snap = await createSnapshot(ctx.projectPath, [parsed.scenePath]);
      snapshotId = snap.id;
    } catch {
      // Snapshot is best-effort; Unity's Undo system remains the primary safety net.
    }
  }

  const env = await tool.run(parsed as never, ctx);
  await safeAppend(ctx.projectPath, {
    timestamp: Date.now(),
    tool: tool.name,
    args: parsed,
    result: env.ok ? "ok" : "error",
    errorCode: env.ok ? undefined : env.error.code,
    snapshotId,
    notes:
      env.ok && typeof (env.data as { summary?: unknown })?.summary === "string"
        ? (env.data as { summary: string }).summary
        : undefined,
  });
  return env;
}

function shouldInvalidateKnowledge(
  tool: AnyToolDef,
  args: Record<string, unknown>,
  data: unknown
): boolean {
  if (args.preview === true) {
    const applied =
      typeof data === "object" &&
      data !== null &&
      (data as { applied?: unknown }).applied === true;
    if (!applied) return false;
  }
  switch (tool.writeTarget) {
    case "script":
    case "asset":
    case "prefab":
    case "editor":
    case "code":
      return true;
    case "scene":
      return tool.name === "unity_save_scene";
    case "console":
    default:
      return false;
  }
}

function describeKnowledgeChange(
  tool: AnyToolDef,
  args: Record<string, unknown>
): string {
  const pathValue = [args.path, args.assetPath, args.scenePath, args.prefabPath]
    .find((value): value is string => typeof value === "string" && value.length > 0);
  return pathValue ? `${tool.name}: ${pathValue}` : tool.name;
}

async function safeAppend(projectPath: string, entry: Parameters<typeof appendAction>[1]): Promise<void> {
  try {
    await appendAction(projectPath, entry);
  } catch {
    // Never let action-logging failure break a tool call.
  }
}

async function safeMarkKnowledgeDirty(projectPath: string, change: string): Promise<void> {
  try {
    await markBrainDirty(projectPath, change);
  } catch {
    // A maintenance failure must not turn a successful Unity edit into a failure.
  }
}
