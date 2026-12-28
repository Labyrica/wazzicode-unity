import { create } from "zustand";
import { summarizeEvent, type EventSummary } from "@/lib/eventSummary";

/** One line in the admin debug log. */
export interface DebugEntry {
  id: number;
  /** Wall-clock time captured. */
  t: number;
  /** Source channel: "stream" | "done" | "error" | "raw". */
  kind: string;
  payload: unknown;
}

/** Cap so a chatty run can't grow the buffer without bound. */
const MAX_ENTRIES = 2000;

interface DebugState {
  entries: DebugEntry[];
  push: (kind: string, ...payloads: unknown[]) => void;
  clear: () => void;
}

let seq = 0;

export const useDebugStore = create<DebugState>((set) => ({
  entries: [],
  push: (kind, ...payloads) =>
    set((s) => {
      const t = Date.now();
      const added = payloads.map((payload) => ({ id: seq++, t, kind, payload }));
      return { entries: [...s.entries, ...added].slice(-MAX_ENTRIES) };
    }),
  clear: () => set({ entries: [] }),
}));

const summaries = new WeakMap<DebugEntry, EventSummary>();

/** Summarized on first look: most entries are never shown to anyone. */
export function entrySummary(entry: DebugEntry): EventSummary {
  let summary = summaries.get(entry);
  if (!summary) {
    summary = summarizeEvent(entry.payload);
    // A terminal `error` event is an error regardless of its shape.
    if (entry.kind === "error") summary = { ...summary, level: "error" };
    summaries.set(entry, summary);
  }
  return summary;
}

/** Full event, indented — the drawer shows this under an expanded row. */
export function pretty(payload: unknown): string {
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

/** Compactly stringify an arbitrary event payload (single-line, for copy-out). */
export function compact(payload: unknown): string {
  try {
    return typeof payload === "string" ? payload : JSON.stringify(payload);
  } catch {
    return String(payload);
  }
}
