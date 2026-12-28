import { z } from "zod";
import { ToolDef } from "../registry.js";
import { ok, err, timed } from "./_helpers.js";
import { generateBrain, type Brain } from "@uvibe/project-brain";
import { projectKnowledgeManifest } from "../knowledgeProjection.js";

const InputShape = {
  write: z.boolean().optional().describe("If true (default), writes the map to .unity-vibe/. If false, only scans and reports."),
  detailLevel: z.enum(["summary", "normal", "full"]).optional(),
};

interface GenerateBrainOutput {
  engine: Brain["engine"];
  manifest: ReturnType<typeof projectKnowledgeManifest>;
  written: string[];
}

export const unityGenerateProjectBrain: ToolDef<typeof InputShape, GenerateBrainOutput> = {
  name: "unity_generate_project_brain",
  description:
    "Rebuilds the maintained Unity project map from the filesystem: engine and package metadata, scenes, prefabs, scripts, declared types, modules, and source-backed relationships. Writes the canonical .unity-vibe/knowledge store plus compact compatibility summaries and returns its coverage and counts; read the map with unity_query_project_brain. Does not require Unity to be running.",
  requires: ["filesystem", "project_brain"],
  inputShape: InputShape,
  async run(args, ctx) {
    const detailLevel = args.detailLevel ?? "normal";
    try {
      const { result, durationMs } = await timed(() =>
        generateBrain({ projectPath: ctx.projectPath, write: args.write ?? true })
      );
      const output: GenerateBrainOutput = {
        engine: result.brain.engine,
        manifest: projectKnowledgeManifest(result.knowledgeBase.manifest),
        written: result.written,
      };
      return ok(output, {
        source: "project_brain",
        durationMs,
        detailLevel,
        projectPath: ctx.projectPath,
      });
    } catch (e: unknown) {
      const m = e instanceof Error ? e.message : String(e);
      return err("INTERNAL_ERROR", `Brain generation failed: ${m}`, {
        source: "project_brain",
        detailLevel,
      });
    }
  },
};
