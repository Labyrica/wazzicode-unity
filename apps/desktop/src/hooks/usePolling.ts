import { useEffect } from "react";

/**
 * Call `poll` every `everyMs` while the window is visible, and once more when it
 * comes back. Each call costs the editor a round trip nobody would see otherwise.
 */
export function usePolling(poll: () => void, everyMs: number, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (!document.hidden) poll();
    };
    const interval = setInterval(tick, everyMs);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [poll, everyMs, enabled]);
}
