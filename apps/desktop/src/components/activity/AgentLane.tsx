import { useEffect, useState } from "react";
import { ChevronIcon } from "@/components/shell/icons";
import { StatusDot } from "@/components/chat/ToolActivityChip";
import { agentTypeLabel } from "@/lib/activityGroups";
import type { ToolActivity } from "@/types/chat";

/**
 * One sub-agent: what it was asked to do and where it is, with its own steps
 * and its report to the lead behind a disclosure.
 */
export default function AgentLane({
  activity,
  steps,
}: {
  activity: ToolActivity;
  steps: ToolActivity[];
}) {
  const [open, setOpen] = useState(false);
  const { agent, status, resultText } = activity;
  const running = status === "running";
  const stepCount = Math.max(steps.length, agent?.stepCount ?? 0);
  const state = running
    ? (agent?.progress ?? steps.at(-1)?.friendlyLabel ?? "Starting…")
    : status === "ok"
      ? "Done"
      : "Did not finish";

  return (
    <div className="w-full min-w-0 animate-appear rounded-lg border border-white/5 bg-ink-850 text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors duration-150 hover:bg-ink-800"
      >
        <StatusDot status={status} />
        <span className="min-w-0 flex-1">
          <span
            className={`block text-fg-muted ${open ? "break-words" : "truncate"}`}
            title={agent?.description}
          >
            <span className="font-medium text-fg">{agentTypeLabel(agent)}</span>{" "}
            {agent?.description ?? activity.friendlyLabel}
          </span>
          <span className="mt-0.5 flex gap-2 text-[11px] text-fg-muted">
            <span className="min-w-0 flex-1 truncate">{state}</span>
            <span className="shrink-0 tabular-nums">
              {stepCount > 0 &&
                `${stepCount} ${stepCount === 1 ? "step" : "steps"} · `}
              {running ? (
                <Elapsed since={activity.startedAt} />
              ) : (
                formatDuration(activity)
              )}
            </span>
          </span>
        </span>
        <ChevronIcon
          className={`shrink-0 text-fg-dim transition-transform duration-150 ${
            open ? "" : "-rotate-90"
          }`}
        />
      </button>
      {open && (
        <div className="space-y-1.5 border-t border-white/5 px-2.5 py-1.5">
          {steps.length > 0 && (
            <ol className="space-y-0.5">
              {steps.map((step) => (
                <StepRow key={step.id} activity={step} />
              ))}
            </ol>
          )}
          {resultText ? (
            <p className="selectable max-h-40 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed text-fg-muted">
              {resultText}
            </p>
          ) : (
            steps.length === 0 && (
              <p className="text-fg-muted">Its steps will show up here.</p>
            )
          )}
        </div>
      )}
    </div>
  );
}

export function StepRow({ activity }: { activity: ToolActivity }) {
  return (
    <li className="flex items-center gap-2 py-0.5 text-xs">
      <StatusDot status={activity.status} />
      <span className="min-w-0 flex-1 truncate text-fg-muted" title={activity.name}>
        {activity.friendlyLabel}
      </span>
      <span className="shrink-0 tabular-nums text-[10px] text-fg-dim">
        {formatDuration(activity)}
      </span>
    </li>
  );
}

/** Ticks on its own, so the lane around it doesn't have to. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <>{formatSeconds(Math.floor((now - since) / 1000))}</>;
}

function formatSeconds(seconds: number): string {
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** Human duration for a finished activity; empty while still running. */
function formatDuration(a: ToolActivity): string {
  if (a.status === "running" || !a.endedAt) return "";
  const ms = a.endedAt - a.startedAt;
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return formatSeconds(Math.round(ms / 1000));
}
