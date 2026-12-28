import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStreamBatcher } from "./streamBatcher";

describe("createStreamBatcher", () => {
  const frames = new Map<number, () => void>();
  let delivered: string[][];
  let clock: number;

  const batcher = () =>
    createStreamBatcher<string>((batch) => delivered.push(batch));
  function runFrame() {
    const due = [...frames.values()];
    frames.clear();
    for (const callback of due) callback();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    frames.clear();
    delivered = [];
    clock = 0;
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    vi.spyOn(performance, "now").mockImplementation(() => clock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("delivers one frame's lines together, in order", () => {
    const { push } = batcher();
    push("a");
    push("b");
    expect(delivered).toEqual([]);
    runFrame();
    push("c");
    runFrame();
    expect(delivered).toEqual([["a", "b"], ["c"]]);
  });

  it("falls back to a timer when no frames come", () => {
    const { push } = batcher();
    push("a");
    vi.advanceTimersByTime(100);
    expect(delivered).toEqual([["a"]]);
  });

  it("delivers on arrival when timers are held back as well", () => {
    const { push } = batcher();
    push("a");
    clock = 1000;
    push("b");
    expect(delivered).toEqual([["a", "b"]]);
  });

  it("flushes at once and doesn't deliver again later", () => {
    const { push, flush } = batcher();
    push("a");
    flush();
    expect(delivered).toEqual([["a"]]);
    runFrame();
    vi.advanceTimersByTime(1000);
    flush();
    expect(delivered).toEqual([["a"]]);
  });
});
