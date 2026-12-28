import { z } from "zod";
import {
  MAX_QUERY_LIMIT,
  ensureBrainCurrent,
  queryKnowledgeBase,
  type KnowledgeEntityKind,
} from "@uvibe/project-brain";
import { projectBrainQuery, projectCoverage } from "../knowledgeProjection.js";
import { ToolDef } from "../registry.js";
import { err, ok, timed } from "./_helpers.js";

const ENTITY_KINDS = [
  "project",
  "package",
  "scene",
  "prefab",
  "script",
  "type",
  "module",
] as const satisfies readonly KnowledgeEntityKind[];

const InputShape = {
  query: z
    .string()
    .min(1)
    .max(2000)
    .describe("One focused project-specific question or search phrase, such as 'what handles saving?'."),
  kinds: z
    .array(z.enum(ENTITY_KINDS))
    .max(ENTITY_KINDS.length)
    .optional()
    .describe("Optional entity kinds to search. Omit to search the whole project map."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_QUERY_LIMIT)
    .optional()
    .describe("Maximum matches (default 4, or all up to 50 when the reference graph answers)."),
};

type ProjectBrainQueryOutput = ReturnType<typeof projectBrainQuery> & Partial<ReturnType<typeof projectCoverage>>;

export const unityQueryProjectBrain: ToolDef<
  typeof InputShape,
  ProjectBrainQueryOutput
> = {
  name: "unity_query_project_brain",
  description:
    "Answers one focused architecture, ownership, script, type, scene, prefab, package, or dependency question from the maintained project map, with file and line. 'what uses X', 'X dependencies', 'types derived from X' and 'scripts in the X folder' are answered completely from the reference graph (matchedBy: relations); anything else returns the closest matches (matchedBy: text). Ask separate questions for unrelated concerns. Does not require Unity to be running.",
  requires: ["filesystem", "project_brain"],
  inputShape: InputShape,
  async run(args, ctx) {
    try {
      const { result, durationMs } = await timed(async () => {
        const { knowledgeBase: knowledge } = await ensureBrainCurrent(ctx.projectPath);
        const { coverage } = knowledge.manifest;
        return {
          ...projectBrainQuery(queryKnowledgeBase(knowledge, args)),
          ...(coverage.complete ? {} : projectCoverage(coverage)),
        };
      });
      return ok(result, {
        source: "project_brain",
        durationMs,
        projectPath: ctx.projectPath,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return err("INTERNAL_ERROR", `Project-map query failed: ${message}`, {
        source: "project_brain",
        projectPath: ctx.projectPath,
      });
    }
  },
};
