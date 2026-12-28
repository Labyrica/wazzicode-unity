import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { z, ZodRawShape } from "zod";
import { BridgeMethod, BridgeResponse, PRODUCT_VERSION, ToolEnvelope, err } from "@uvibe/core";
import { BridgeClient, createHttpBridgeClient, HttpBridgeOptions, timeoutForMethod } from "@uvibe/bridge-client";
import { ensureBrainCurrent, readKnowledgeOverview, type KnowledgeOverview } from "@uvibe/project-brain";
import { createMockBridgeClient } from "./mockBridge.js";
import { allTools } from "./tools/index.js";
import { AnyToolDef, ToolContext } from "./registry.js";
import { ensureUnityPackageCurrent } from "./selfUpdate.js";
import { executeTool } from "./execute.js";
import { ToolGroupController, defaultActiveGroups } from "./groups.js";
import { toolAnnotations, toolMeta } from "./annotations.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { composeInstructions } from "./instructions.js";
import { createProgressReporter, type ConfirmElicitor, type ProgressReporter } from "./interaction.js";

type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface FrameLike {
  index?: unknown;
  tMs?: unknown;
  imageBase64?: unknown;
}

/**
 * If the envelope carries base64 image bytes, surface them as multimodal `image` content blocks
 * so Claude can SEE them: one image for a screenshot tool, or a labelled sequence for a frame
 * capture. The text leaves the bytes out; a frame's `returned` flag says that its image is attached.
 * It also leaves out `meta`, which describes our own call, unless it says that the data is made up.
 */
function shapeContent(env: ToolEnvelope<unknown>): McpContent[] {
  const content: McpContent[] = [];
  let shownData = env.ok ? env.data : undefined;
  if (env.ok && typeof env.data === "object" && env.data !== null) {
    const data = env.data as { pngBase64?: unknown; mimeType?: unknown; frames?: unknown };
    const mime = typeof data.mimeType === "string" ? data.mimeType : "image/png";
    if (typeof data.pngBase64 === "string" && data.pngBase64.length > 0) {
      content.push({ type: "image", data: data.pngBase64, mimeType: mime });
      shownData = { ...data, pngBase64: undefined };
    } else if (Array.isArray(data.frames)) {
      const frames = data.frames as FrameLike[];
      const shown = frames.filter((f) => typeof f.imageBase64 === "string" && f.imageBase64.length > 0);
      for (const [i, frame] of shown.entries()) {
        const t = typeof frame.tMs === "number" ? Math.round(frame.tMs) : 0;
        content.push({ type: "text", text: `Frame ${i + 1}/${shown.length} — t=+${t}ms` });
        content.push({ type: "image", data: frame.imageBase64 as string, mimeType: mime });
      }
      shownData = {
        ...data,
        savedPaths: undefined, // each frame names its own file
        frames: frames.map((f) => ({ ...f, imageBase64: undefined })),
      };
    }
  }
  content.push({
    type: "text",
    text: JSON.stringify({
      ...env,
      data: shownData,
      warnings: env.ok && env.warnings.length > 0 ? env.warnings : undefined,
      meta: env.meta.source === "mock" ? { source: "mock" } : undefined,
    }),
  });
  return content;
}

type ToolCallExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/**
 * Per-call view of the context, carrying the two channels that only exist while a request is in
 * flight: progress notifications (only when the client sent a progressToken) and elicitation (only
 * when the client declared the capability; Codex CLI does not). Tools that don't use them are
 * unaffected, and a context built outside a request simply has neither.
 */
function callContext(
  ctx: ToolContext,
  server: McpServer,
  extra: ToolCallExtra,
  onProgress: ProgressReporter | undefined
): ToolContext {
  const confirm: ConfirmElicitor | undefined = server.server.getClientCapabilities()?.elicitation
    ? async (request) => {
        try {
          const result = await server.server.elicitInput({
            message: request.message,
            requestedSchema: {
              type: "object",
              properties: {
                [request.field]: {
                  type: "boolean",
                  title: request.fieldTitle,
                  description: request.fieldDescription,
                },
              },
              required: [request.field],
            },
          });
          if (result.action !== "accept") return result.action;
          return result.content?.[request.field] === true ? "accept" : "decline";
        } catch {
          // Client advertised elicitation but couldn't serve it — fall back to the non-interactive path.
          return "unsupported";
        }
      }
    : undefined;

  return {
    ...ctx,
    bridge: endWaitsOnCancel(ctx.bridge, extra.signal),
    signal: extra.signal,
    ...(onProgress ? { onProgress } : {}),
    ...(confirm ? { confirmWithUser: confirm } : {}),
  };
}

/**
 * Ends a wait inside Unity (compile, tests, play mode) once the client has cancelled the call, so an
 * abandoned unity_verify does not hold the project for minutes. Only the waits: the calls around them
 * still go through, or a cancelled smoke test would leave the Editor in play mode.
 */
function endWaitsOnCancel(bridge: BridgeClient, signal: AbortSignal): BridgeClient {
  const cancelled: BridgeResponse<never> = {
    id: "cancelled",
    ok: false,
    result: null,
    error: { code: "INTERNAL_ERROR", message: "The client cancelled this call." },
    meta: {},
  };
  return {
    source: bridge.source,
    isConnected: () => bridge.isConnected(),
    health: () => bridge.health?.() ?? Promise.resolve(null),
    call: <T>(method: BridgeMethod, params?: Record<string, unknown>) => {
      if (!method.endsWith(".await")) return bridge.call<T>(method, params);
      if (signal.aborted) return Promise.resolve(cancelled);
      let onAbort = (): void => undefined;
      const aborted = new Promise<BridgeResponse<T>>((resolve) => {
        onAbort = () => resolve(cancelled);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return Promise.race([bridge.call<T>(method, params), aborted]).finally(() =>
        signal.removeEventListener("abort", onAbort)
      );
    },
  };
}

export interface ServeOptions {
  mock?: boolean;
  projectPath?: string;
  bridge?: HttpBridgeOptions;
  /** If provided, the server uses this bridge instead of creating one. */
  bridgeOverride?: BridgeClient;
}

export function buildContext(opts: ServeOptions = {}): ToolContext {
  const projectPath = opts.projectPath ?? process.env.UVIBE_PROJECT ?? process.cwd();
  const bridge =
    opts.bridgeOverride ??
    (opts.mock || process.env.UVIBE_MOCK === "1"
      ? createMockBridgeClient()
      : createHttpBridgeClient({ projectPath, ...(opts.bridge ?? {}) }));
  return {
    bridge,
    projectPath,
    configMockMode: opts.mock === true || process.env.UVIBE_MOCK === "1",
    tools: allTools,
  };
}

export function createServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    {
      name: "unity-vibe-os",
      version: PRODUCT_VERSION,
    },
    {
      // Delivered to Claude Code on connect — teaches the workflows in the user's project.
      // Static text + generated primer share the client's 2KB window; composeInstructions
      // trims the primer to fit rather than letting the client silently drop the tail.
      instructions: composeInstructions(ctx.projectKnowledgePrimer),
    }
  );

  // Tool-group controller: registers each tool's handle and disables the ones whose group is not
  // active at startup (e.g. codegen). unity_manage_tools drives it live via the context.
  const controller = ctx.toolGroups ?? new ToolGroupController(defaultActiveGroups());
  ctx.toolGroups = controller;

  for (const tool of allTools) {
    const meta = toolMeta(tool);
    const registered = server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputShape,
        annotations: toolAnnotations(tool),
        ...(meta ? { _meta: meta } : {}),
      },
      async (rawArgs: unknown, extra: ToolCallExtra) => {
        const progress = createProgressReporter(extra);
        try {
          const parsed = z.object(tool.inputShape).parse(rawArgs ?? {});
          const env = await executeTool(tool, parsed, callContext(ctx, server, extra, progress?.report));
          return {
            content: shapeContent(env),
            isError: env.ok ? false : true,
          };
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          const env = err("INVALID_ARGUMENT", `Tool ${tool.name} input invalid or threw: ${msg}`, {
            source: ctx.bridge.source,
          });
          return {
            content: shapeContent(env),
            isError: true,
          };
        } finally {
          progress?.stop();
        }
      }
    );
    controller.register(tool.name, registered);
  }

  // Claude Code surfaces these as /mcp__unity-vibe-os__<name> slash commands.
  registerPrompts(server);
  // Claude Code lets the user @-mention these unity:// resources.
  registerResources(server, ctx);

  return server;
}

/** Long enough for the client to list the tools first; the scan would compete with that. */
const BRAIN_REFRESH_DELAY_MS = 300;

export async function startMcpServer(
  opts: ServeOptions = {},
  transport: Transport = new StdioServerTransport(),
): Promise<void> {
  const ctx = buildContext(opts);
  // Before anything else: the Editor package and this server ship together and speak one
  // protocol version, so a project carrying a stale embedded copy is a defect the server can
  // fix by itself. Startup is the right moment — Unity re-imports once, instead of mid-task.
  await ensureUnityPackageCurrent(ctx.projectPath, {
    mock: ctx.configMockMode,
    log: (message) => process.stderr.write(`${message}\n`),
  });
  const overview = await readKnowledgeOverview(ctx.projectPath, 8);
  if (overview) ctx.projectKnowledgePrimer = renderKnowledgePrimer(overview);
  const server = createServer(ctx);
  // The client waits for the handshake at the start of every turn, so the map catches up afterwards.
  // Orientation/query tools bring it up to date themselves and surface its errors.
  server.server.oninitialized = () => {
    setTimeout(() => void ensureBrainCurrent(ctx.projectPath).catch(() => undefined), BRAIN_REFRESH_DELAY_MS).unref();
  };
  await server.connect(transport);
}

function renderKnowledgePrimer({ manifest, modules }: KnowledgeOverview): string {
  // Kept short on purpose: this shares the client's 2KB instructions window with
  // SERVER_INSTRUCTIONS, and composeInstructions trims whatever still doesn't fit.
  const coverage = manifest.coverage.complete
    ? "complete"
    : `partial ${manifest.coverage.scanned}/${manifest.coverage.discovered}`;
  return [
    `PROJECT MAP (generated): ${manifest.project.name}. Coverage ${coverage}, ${manifest.coverage.counts.firstPartyScripts} first-party scripts.`,
    modules.length ? `Modules: ${modules.join(", ")}.` : "Modules: none detected.",
  ].join("\n");
}

export {
  createHttpBridgeClient,
  createMockBridgeClient,
  timeoutForMethod,
  type BridgeClient,
  type HttpBridgeOptions,
};
export { allTools } from "./tools/index.js";
export { selectReturnedFrames } from "./tools/unityCaptureFrames.js";
export type { ToolContext, ToolDef } from "./registry.js";
export { ToolGroupController, defaultActiveGroups, groupOf, isKnownGroup, TOOL_GROUPS } from "./groups.js";
export { toolAnnotations, toolMeta, type ToolAnnotations } from "./annotations.js";
export { ensureUnityPackageCurrent, syncEditorPackage } from "./selfUpdate.js";
export {
  reportProgress,
  confirmWithUser,
  type ConfirmElicitor,
  type ElicitDecision,
  type InteractionContext,
  type ProgressReporter,
} from "./interaction.js";
export { UNITY_PROMPTS, registerPrompts } from "./prompts.js";
export {
  registerResources,
  readSceneHierarchyResource,
  readConsoleResource,
  readActionLogResource,
  readProjectBrainResource,
} from "./resources.js";
export { SERVER_INSTRUCTIONS, INSTRUCTIONS_BUDGET_BYTES, composeInstructions } from "./instructions.js";
