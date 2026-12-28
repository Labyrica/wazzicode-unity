import type { SubAgent, ToolActivity } from "@/types/chat";

/** One of the lead's steps. `steps` is set when a sub-agent worked under it. */
export interface ActivityGroup {
  activity: ToolActivity;
  steps?: ToolActivity[];
}

/**
 * Nest each sub-agent's steps under the call that started it, keeping the order
 * the lead worked in. What an agent's own sub-agents did joins its lane, and a
 * step whose agent is missing stays at the top level instead of disappearing.
 */
export function groupActivities(
  activities: readonly ToolActivity[],
): ActivityGroup[] {
  const groups: ActivityGroup[] = [];
  const byCall = new Map<string, ActivityGroup>();
  for (const activity of activities) {
    let group = activity.parentId ? byCall.get(activity.parentId) : undefined;
    if (group) {
      (group.steps ??= []).push(activity);
    } else {
      group = { activity, steps: activity.agent ? [] : undefined };
      groups.push(group);
    }
    byCall.set(activity.toolUseId, group);
  }
  return groups;
}

/** "scout" → "Scout", "general-purpose" → "General purpose". */
export function agentTypeLabel(agent: SubAgent | undefined): string {
  const words = agent?.type?.replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "Agent";
}

/**
 * What the run is doing right now, in one line. Parallel agents are counted:
 * naming whichever of them stepped last would flicker between them.
 */
export function currentStepLabel(
  activities: readonly ToolActivity[],
): string | null {
  const running = activities.filter((a) => a.status === "running" && !a.parentId);
  const own = running.filter((a) => !a.agent).at(-1);
  if (own) return own.friendlyLabel;
  if (running.length > 1) return `${running.length} agents working`;
  const [only] = running;
  if (!only) return null;
  return only.agent?.description
    ? `${agentTypeLabel(only.agent)}: ${only.agent.description}`
    : only.friendlyLabel;
}
