import { promises as fs } from "node:fs";
import path from "node:path";

export interface ActionLogEntry {
  timestamp: number;
  tool: string;
  args?: Record<string, unknown>;
  result: "ok" | "error" | "blocked";
  errorCode?: string;
  snapshotId?: string;
  notes?: string;
}

export async function appendAction(projectPath: string, entry: ActionLogEntry): Promise<void> {
  const file = path.join(projectPath, ".unity-vibe", "action_log.jsonl");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, JSON.stringify(entry) + "\n", "utf8");
}

export async function readActions(projectPath: string, limit = 100): Promise<ActionLogEntry[]> {
  const file = path.join(projectPath, ".unity-vibe", "action_log.jsonl");
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return [];
  }
  return raw.split("\n").filter(Boolean).slice(-limit).flatMap((line) => {
    try {
      return [JSON.parse(line) as ActionLogEntry];
    } catch {
      return []; // A process killed in mid-write leaves a torn line; the others still count.
    }
  });
}
