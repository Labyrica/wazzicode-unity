import { describe, expect, it } from "vitest";
import type { ToolActivity } from "@/types/chat";
import {
  agentTypeLabel,
  currentStepLabel,
  groupActivities,
} from "./activityGroups";

function step(id: string, fields: Partial<ToolActivity> = {}): ToolActivity {
  return {
    id,
    toolUseId: id,
    name: "Read",
    friendlyLabel: `Step ${id}`,
    status: "running",
    startedAt: 0,
    ...fields,
  };
}
const scout = (id: string, fields: Partial<ToolActivity> = {}) =>
  step(id, {
    name: "Agent",
    agent: { type: "scout", description: `Look into ${id}` },
    ...fields,
  });

/** `lead`, or `agent(step step)` for a lane. */
const shape = (activities: ToolActivity[]) =>
  groupActivities(activities).map(({ activity, steps }) =>
    steps ? `${activity.id}(${steps.map((s) => s.id).join(" ")})` : activity.id,
  );

describe("groupActivities", () => {
  it("nests interleaved steps under their own agent, in the lead's order", () => {
    expect(
      shape([
        step("plan"),
        scout("a"),
        scout("b"),
        step("b1", { parentId: "b" }),
        step("a1", { parentId: "a" }),
        step("b2", { parentId: "b" }),
        step("verify"),
      ]),
    ).toEqual(["plan", "a(a1)", "b(b1 b2)", "verify"]);
  });

  it("shows an agent before its first step", () => {
    expect(shape([scout("a")])).toEqual(["a()"]);
  });

  it("folds an agent's own sub-agents into its lane", () => {
    expect(
      shape([
        scout("a"),
        scout("inner", { parentId: "a" }),
        step("deep", { parentId: "inner" }),
      ]),
    ).toEqual(["a(inner deep)"]);
  });

  it("makes a lane of any call that steps were taken under", () => {
    expect(shape([step("skill"), step("s1", { parentId: "skill" })])).toEqual([
      "skill(s1)",
    ]);
  });

  it("keeps a step whose agent is missing", () => {
    expect(shape([step("orphan", { parentId: "gone" })])).toEqual(["orphan"]);
  });

  it("leaves sessions saved before agents were tracked flat", () => {
    expect(shape([step("old", { name: "Agent" }), step("read")])).toEqual([
      "old",
      "read",
    ]);
  });
});

describe("currentStepLabel", () => {
  it("counts parallel agents instead of naming whichever stepped last", () => {
    const agents = [scout("a"), scout("b")];
    expect(currentStepLabel(agents)).toBe("2 agents working");
    expect(
      currentStepLabel([...agents, step("b1", { parentId: "b" })]),
    ).toBe("2 agents working");
  });

  it("names a lone agent by its task", () => {
    expect(currentStepLabel([scout("a", { status: "ok" }), scout("b")])).toBe(
      "Scout: Look into b",
    );
  });

  it("puts the lead's own step first", () => {
    expect(currentStepLabel([scout("a"), step("verify")])).toBe("Step verify");
  });

  it("is empty between steps", () => {
    expect(currentStepLabel([step("read", { status: "ok" })])).toBeNull();
  });
});

describe("agentTypeLabel", () => {
  it("reads as words", () => {
    expect(agentTypeLabel({ type: "scout" })).toBe("Scout");
    expect(agentTypeLabel({ type: "general-purpose" })).toBe("General purpose");
    expect(agentTypeLabel(undefined)).toBe("Agent");
  });
});
