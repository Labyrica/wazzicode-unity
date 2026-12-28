import { beforeEach, describe, expect, it } from "vitest";
import { entrySummary, useDebugStore } from "./useDebugStore";

describe("debug log", () => {
  beforeEach(() => useDebugStore.getState().clear());

  it("keeps the newest entries of a batch that overruns the cap", () => {
    const { push } = useDebugStore.getState();
    push("stream", "first");
    push("stream", ...Array.from({ length: 2000 }, (_, i) => i));
    const { entries } = useDebugStore.getState();
    expect(entries).toHaveLength(2000);
    expect(entries[0].payload).toBe(0);
    expect(entries.at(-1)?.payload).toBe(1999);
  });

  it("marks a terminal error whatever its shape", () => {
    useDebugStore.getState().push("error", { friendly: "Stopped.", raw: "" });
    expect(entrySummary(useDebugStore.getState().entries[0]).level).toBe("error");
  });
});
