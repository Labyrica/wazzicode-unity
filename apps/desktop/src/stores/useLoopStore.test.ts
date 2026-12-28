import { describe, expect, it, vi } from "vitest";

const loopStart = vi.hoisted(() => vi.fn());
vi.mock("@/api", () => ({ api: { loopStart } }));

import { DEFAULT_LOOP_OPTIONS } from "@/types/loop";
import { useLoopStore } from "./useLoopStore";

describe("starting Auto mode", () => {
  it("tells the caller whether the run really started", async () => {
    const { start } = useLoopStore.getState();
    loopStart.mockRejectedValueOnce("busy: chat");
    expect(await start("/project", "A menu", DEFAULT_LOOP_OPTIONS)).toBe(false);
    expect(useLoopStore.getState()).toMatchObject({
      starting: false,
      error: "Something is already running for this project.",
    });

    loopStart.mockResolvedValueOnce(undefined);
    expect(await start("/project", "A menu", DEFAULT_LOOP_OPTIONS)).toBe(true);
    expect(useLoopStore.getState().error).toBeNull();
  });
});
