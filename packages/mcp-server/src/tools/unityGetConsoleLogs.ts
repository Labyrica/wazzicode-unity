import { z } from "zod";
import { ToolContext, ToolDef } from "../registry.js";
import { BRIDGE_METHODS, bridgeCall } from "./_helpers.js";
import { ConsoleLog, ConsoleLogsResult, ToolEnvelope } from "@uvibe/core";

/** ConsoleCapture.cs keeps this many entries. */
export const CONSOLE_CAPACITY = 2000;
const DEFAULT_LISTED_LOGS = 200;

const InputShape = {
  level: z.enum(["all", "warning_or_error", "error"]).optional(),
  limit: z.number().int().min(1).max(CONSOLE_CAPACITY).optional().describe(`Most entries to return, the latest ones. Default ${DEFAULT_LISTED_LOGS}.`),
  sinceTimestamp: z.number().optional().describe("Unix ms; only return logs after this time."),
  query: z
    .string()
    .max(500)
    .optional()
    .describe("Case-insensitive substring to match in the message or stack trace."),
  detailLevel: z.enum(["summary", "normal", "full"]).optional(),
};
type ConsoleArgs = z.infer<z.ZodObject<typeof InputShape>>;

export const unityGetConsoleLogs: ToolDef<typeof InputShape, ConsoleLogsResult> = {
  name: "unity_get_console_logs",
  description:
    "Returns Unity console logs captured since the UnityVibeOS package loaded. Logs are captured via Application.logMessageReceivedThreaded; logs emitted before package load are not retained (documented limitation). An entry that repeats, such as an error in Update(), is listed once with its `count` and `lastTimestamp`. Filter by level, time, and a case-insensitive message/stack substring.",
  requires: ["unity_bridge"],
  inputShape: InputShape,
  async run(args, ctx) {
    const env = await readConsoleLogs({ ...args, limit: CONSOLE_CAPACITY }, ctx);
    if (!env.ok) return env;
    const query = args.query?.trim().toLowerCase();
    const matching = query
      ? env.data.logs.filter(
          (entry) =>
            entry.message.toLowerCase().includes(query) ||
            (entry.stackTrace ?? "").toLowerCase().includes(query)
        )
      : env.data.logs;
    const { logs, truncated } = joinRepeats(matching, args.limit ?? DEFAULT_LISTED_LOGS);
    return { ...env, data: { ...env.data, logs, truncated: env.data.truncated || truncated } };
  },
};

/** The entries as Unity captured them, for callers that count or compare them. */
export function readConsoleLogs(
  args: Omit<ConsoleArgs, "query">,
  ctx: ToolContext
): Promise<ToolEnvelope<ConsoleLogsResult>> {
  return bridgeCall<ConsoleLogsResult>(
    ctx.bridge,
    BRIDGE_METHODS.consoleGetLogs,
    {
      level: args.level ?? "all",
      limit: args.limit ?? DEFAULT_LISTED_LOGS,
      sinceTimestamp: args.sinceTimestamp,
    },
    args.detailLevel ?? "normal"
  );
}

/** The latest `limit` different entries, in the order in which they first appeared. */
export function joinRepeats(entries: ConsoleLog[], limit: number): { logs: ConsoleLog[]; truncated: boolean } {
  const joined = new Map<string, ConsoleLog>();
  let truncated = false;
  for (const entry of [...entries].sort((a, b) => a.timestamp - b.timestamp).reverse()) {
    const key = JSON.stringify([entry.type, entry.message, entry.stackTrace]);
    const later = joined.get(key);
    if (!later && joined.size >= limit) {
      truncated = true;
      continue;
    }
    joined.delete(key);
    joined.set(key, later
      ? { ...entry, count: (later.count ?? 1) + 1, lastTimestamp: later.lastTimestamp ?? later.timestamp }
      : entry);
  }
  return { logs: [...joined.values()].reverse(), truncated };
}
