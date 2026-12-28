import { describe, expect, it, vi } from "vitest";
import { useStatusStore } from "./useStatusStore";

describe("editor status", () => {
  it("only tells its views about a change", () => {
    const heard = vi.fn();
    const stop = useStatusStore.subscribe(heard);
    const { status, set } = useStatusStore.getState();

    set({ ...status });
    expect(heard).not.toHaveBeenCalled();

    set({ ...status, playMode: true });
    expect(heard).toHaveBeenCalledTimes(1);
    expect(useStatusStore.getState().status.playMode).toBe(true);
    stop();
  });
});
