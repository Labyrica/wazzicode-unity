export interface StreamBatcher<T> {
  push: (item: T) => void;
  /** Deliver what is waiting now, e.g. before a run's terminal event. */
  flush: () => void;
}

const MAX_WAIT_MS = 100;

/**
 * Deliver stream lines together, once per frame, in the order they came.
 *
 * A hidden window gets no frames and its timers may be slowed to a crawl, so a
 * timer backs the frame up, and a line that arrives after the wait is over
 * delivers the batch itself.
 */
export function createStreamBatcher<T>(
  deliver: (batch: T[]) => void,
): StreamBatcher<T> {
  let queue: T[] = [];
  let since = 0;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    deliver(batch);
  }

  return {
    push(item) {
      queue.push(item);
      if (queue.length === 1) {
        since = performance.now();
        frame = requestAnimationFrame(flush);
        timer = setTimeout(flush, MAX_WAIT_MS);
      } else if (performance.now() - since >= MAX_WAIT_MS) {
        flush();
      }
    },
    flush,
  };
}
