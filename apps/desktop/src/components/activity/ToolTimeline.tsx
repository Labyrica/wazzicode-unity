import { memo, useEffect, useMemo, useRef } from "react";
import { groupActivities } from "@/lib/activityGroups";
import { selectActivityMessages, useChatStore } from "@/stores/useChatStore";
import type { ChatMessage, ToolActivity } from "@/types/chat";
import AgentLane, { StepRow } from "./AgentLane";

/** A turn's worth of activity: the prompt that triggered it + its tool calls. */
interface TurnGroup {
  id: string;
  prompt: string;
  activities: ToolActivity[];
}

/**
 * Chronological feed of tool activity, grouped per assistant turn. Auto-scrolls
 * to the newest entry unless the user has scrolled up to read history.
 */
export default function ToolTimeline() {
  const messages = useChatStore(selectActivityMessages);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  const groups = useMemo(() => buildGroups(messages), [messages]);
  const activityCount = groups.reduce((n, g) => n + g.activities.length, 0);

  // Track whether the user is pinned to the bottom.
  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  }

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [activityCount, groups.length]);

  return (
    <div className="flex h-full flex-col">
      <div className="px-3 py-2 text-xs font-medium uppercase tracking-wide text-fg-dim">
        Activity
      </div>
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-y-auto px-3 pb-3"
      >
        {activityCount === 0 ? (
          <div className="px-1 py-6 text-center text-xs text-fg-dim">
            Steps the AI takes in Unity will show up here.
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map((g) => (
              <TurnBlock key={g.id} prompt={g.prompt} activities={g.activities} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const TurnBlock = memo(function TurnBlock({
  prompt,
  activities,
}: Pick<TurnGroup, "prompt" | "activities">) {
  return (
    <div className="animate-appear">
      {prompt && (
        <div className="mb-1.5 truncate text-[11px] text-fg-dim" title={prompt}>
          {prompt}
        </div>
      )}
      <ol className="space-y-0.5 border-l border-white/5 pl-3">
        {groupActivities(activities).map(({ activity, steps }) =>
          steps ? (
            <li key={activity.id} className="py-0.5">
              <AgentLane activity={activity} steps={steps} />
            </li>
          ) : (
            <StepRow key={activity.id} activity={activity} />
          ),
        )}
      </ol>
    </div>
  );
});

/** Pair each assistant turn with the user prompt immediately before it. */
function buildGroups(messages: ChatMessage[]): TurnGroup[] {
  const groups: TurnGroup[] = [];
  let lastPrompt = "";
  for (const m of messages) {
    if (m.role === "user") {
      lastPrompt = m.text;
      continue;
    }
    if (m.activities.length > 0) {
      groups.push({ id: m.id, prompt: lastPrompt, activities: m.activities });
    }
  }
  return groups;
}
