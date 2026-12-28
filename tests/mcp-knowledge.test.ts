import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { err, ok } from "@uvibe/core";
import { allTools, buildContext, createMockBridgeClient } from "@uvibe/mcp-server";
import {
  KNOWLEDGE_SCHEMA_VERSION,
  generateBrain,
  knowledgeDirectory,
  markBrainDirty,
  type BrainQueryResult,
  type KnowledgeEntity,
  type KnowledgeManifest,
} from "@uvibe/project-brain";
import { DEFAULT_CONFIG, writeConfig } from "@uvibe/safety";
import { executeTool } from "../packages/mcp-server/src/execute.js";
import {
  KNOWLEDGE_QUERY_MAX_BYTES,
  KNOWLEDGE_RELATION_QUERY_MAX_BYTES,
  projectBrainQuery,
} from "../packages/mcp-server/src/knowledgeProjection.js";
import type { AnyToolDef } from "../packages/mcp-server/src/registry.js";
import { readProjectBrainResource } from "../packages/mcp-server/src/resources.js";

interface MapAnswer {
  matchedBy: string;
  omitted?: number;
  coverage?: string;
  matches: Array<{
    entity: { name: string; path?: string };
    facts?: Array<{ key: string; value: unknown; line?: number }>;
  }>;
}

describe("mcp-server/project-map invalidation", () => {
  it("answers through the public MCP query tool with coverage and evidence", async () => {
    const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "uvibe-map-query-"));
    try {
      await copyDirectory(
        path.resolve("tests/fixtures/sample-unity-project"),
        projectPath
      );
      await fs.writeFile(
        path.join(projectPath, "Assets", "Scripts", "FishSoulPickupSystem.cs"),
        "public class FishSoulPickupSystem\n{\n    public static void Drop() {}\n    private static void UpdateDrop() {}\n}\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(projectPath, "Assets", "Scripts", "OffscreenTargetIndicator.cs"),
        "public class OffscreenTargetIndicator\n{\n    private void LateUpdate() {}\n    private bool ShouldShowTargetIndicator() => true;\n}\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(projectPath, "Assets", "Scripts", "TutorialScreenManager.cs"),
        "public class TutorialScreenManager\n{\n    private void OnInputDeviceChanged(InputDeviceKind deviceKind) {}\n}\npublic enum InputDeviceKind { Keyboard, Gamepad }\n",
        "utf8",
      );
      const dependencyNames = Array.from({ length: 12 }, (_, index) => `Dependency${index}`);
      await fs.writeFile(
        path.join(projectPath, "Assets", "Scripts", "DependencyGraph.cs"),
        [
          ...dependencyNames.map((name) => `public class ${name} {}`),
          "public class Central",
          "{",
          ...dependencyNames.map((name, index) => `    private ${name} dependency${index};`),
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      await generateBrain({ projectPath });
      const context = buildContext({
        bridgeOverride: createMockBridgeClient(),
        projectPath,
      });
      const tool = allTools.find(
        (candidate) => candidate.name === "unity_query_project_brain"
      );
      expect(tool).toBeDefined();

      const ask = async (args: Record<string, unknown>): Promise<MapAnswer> => {
        const response = await tool!.run(args as never, context);
        if (!response.ok) throw new Error(response.error.message);
        return response.data as MapAnswer;
      };

      const audio = (await ask({ query: "what handles audio?", limit: 5 })).matches
        .find((match) => match.entity.name === "AudioManager");
      expect(audio?.entity.path).toMatch(/AudioManager\.cs$/);
      expect(audio?.facts?.length).toBeGreaterThan(0);

      const player = (await ask({ query: "Update", kinds: ["type"], limit: 5 })).matches
        .find((match) => match.entity.name === "PlayerController");
      expect(player?.entity.path).toBe("Assets/Scripts/PlayerController.cs");
      expect(player?.facts?.find((fact) => fact.key === "memberSignature" && String(fact.value).includes("Update"))?.line)
        .toBe(9);

      for (const expected of [
        {
          query: "What system drops fish-soul pickups?",
          entity: "FishSoulPickupSystem",
          member: "Drop",
          line: 3,
        },
        {
          query: "What updates off-screen target indicators?",
          entity: "OffscreenTargetIndicator",
          member: "LateUpdate",
          line: 3,
        },
        {
          query: "What responds when the active input device changes on tutorial screens?",
          entity: "TutorialScreenManager",
          member: "OnInputDeviceChanged",
          line: 3,
        },
      ]) {
        const answer = await ask({ query: expected.query });
        expect(answer.matchedBy).toBe("text");
        expect(answer.coverage).toBeUndefined();
        const match = answer.matches.find((candidate) => candidate.entity.name === expected.entity);
        expect(match?.facts).toEqual(expect.arrayContaining([
          expect.objectContaining({ value: expect.stringContaining(expected.member), line: expected.line }),
        ]));
      }

      const derived = await ask({ query: "types derived from ScriptableObject", kinds: ["type"] });
      expect(derived.matchedBy).toBe("relations");
      expect(derived.matches.some((match) => match.entity.name === "WeaponData")).toBe(true);

      const dependencies = await ask({ query: "Central dependencies", kinds: ["type"] });
      expect(dependencies.matchedBy).toBe("relations");
      expect(dependencies.omitted).toBeUndefined();
      expect(dependencies.matches.map((match) => match.entity.name)).toEqual(
        expect.arrayContaining(Array.from({ length: 12 }, (_, index) => `Dependency${index}`)),
      );

      const orient = allTools.find((candidate) => candidate.name === "unity_orient");
      expect(orient).toBeDefined();
      const oriented = await orient!.run(
        { task: "what handles audio?", problemLimit: 0 } as never,
        context
      );
      expect(oriented.ok).toBe(true);
      if (oriented.ok) {
        const { brain } = oriented.data as { brain: { coverage: string; relevant?: MapAnswer } };
        expect(brain.coverage).toBe("complete");
        expect(brain.relevant?.matches.some((match) => match.entity.name === "AudioManager")).toBe(true);
      }
    } finally {
      await fs.rm(projectPath, { recursive: true, force: true });
    }
  });

  it("marks only successful, persistent writes dirty", async () => {
    const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "uvibe-map-invalidation-"));
    const manifestPath = path.join(knowledgeDirectory(projectPath), "manifest.json");
    const context = buildContext({
      bridgeOverride: createMockBridgeClient(),
      projectPath,
    });
    const tool = scriptWriteTool();

    try {
      await writeManifest(manifestPath);
      const success = await executeTool(tool, { path: "Assets/Player.cs" }, context);
      expect(success.ok).toBe(true);
      await expect(readDirty(manifestPath)).resolves.toMatchObject({
        value: true,
        reasons: [{ change: "unity_test_script_write: Assets/Player.cs" }],
      });

      await writeManifest(manifestPath);
      const preview = await executeTool(
        tool,
        { path: "Assets/Player.cs", preview: true },
        context
      );
      expect(preview.ok).toBe(true);
      await expect(readDirty(manifestPath)).resolves.toEqual({ value: false, reasons: [] });

      await writeManifest(manifestPath);
      const failed = await executeTool(
        scriptWriteTool(false),
        { path: "Assets/Player.cs" },
        context
      );
      expect(failed.ok).toBe(false);
      await expect(readDirty(manifestPath)).resolves.toEqual({ value: false, reasons: [] });

      await writeManifest(manifestPath);
      await writeConfig(projectPath, { ...DEFAULT_CONFIG, safetyMode: "read_only" });
      const blocked = await executeTool(tool, { path: "Assets/Player.cs" }, context);
      expect(blocked.ok).toBe(false);
      await expect(readDirty(manifestPath)).resolves.toEqual({ value: false, reasons: [] });
    } finally {
      await fs.rm(projectPath, { recursive: true, force: true });
    }
  });

  it("bounds projected matches, facts, neighbors, evidence, and serialized output", () => {
    const raw = syntheticLargeQuery();
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const wrapper = 100;

    const fromText = projectBrainQuery(raw);
    expect(fromText.matches.length).toBeGreaterThan(1);
    expect(fromText.matches.length).toBeLessThan(20);
    expect(size(fromText)).toBeLessThanOrEqual(KNOWLEDGE_QUERY_MAX_BYTES + wrapper);

    const fromGraph = projectBrainQuery({ ...raw, matchedBy: "relations", total: 80 });
    expect(fromGraph.matches.length).toBeGreaterThan(fromText.matches.length);
    expect(size(fromGraph)).toBeLessThanOrEqual(KNOWLEDGE_RELATION_QUERY_MAX_BYTES + wrapper);
    expect(fromGraph.omitted).toBe(80 - fromGraph.matches.length);

    const first = fromText.matches[0];
    expect(first.entity.path).toContain("HugeScript0.cs");
    expect(first.facts).toHaveLength(3);
    expect(first.factCount).toBe(20);
    expect(first.neighbors).toHaveLength(3);
    expect(first.neighborCount).toBe(8);
    expect(first.facts?.[0]).toMatchObject({ line: 1, evidence: expect.stringMatching(/^line 0: .*…$/) });
    expect(first.facts?.[0]?.evidence?.length).toBeLessThanOrEqual(240);
  });

  it("refreshes a dirty project-brain resource before serving its index", async () => {
    const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "uvibe-map-resource-"));
    try {
      await copyDirectory(
        path.resolve("tests/fixtures/sample-unity-project"),
        projectPath
      );
      await generateBrain({ projectPath });
      await markBrainDirty(projectPath, "known MCP write");
      const indexPath = path.join(knowledgeDirectory(projectPath), "index.md");
      await fs.writeFile(indexPath, "STALE INDEX CLAIMING CLEAN\n", "utf8");

      const context = buildContext({
        bridgeOverride: createMockBridgeClient(),
        projectPath,
      });
      const resource = await readProjectBrainResource(context);
      expect(resource.contents[0].mimeType).toBe("text/markdown");
      expect(resource.contents[0].text).not.toContain("STALE INDEX CLAIMING CLEAN");
      await expect(readDirty(path.join(knowledgeDirectory(projectPath), "manifest.json")))
        .resolves.toEqual({ value: false, reasons: [] });
    } finally {
      await fs.rm(projectPath, { recursive: true, force: true });
    }
  });
});

function scriptWriteTool(succeeds = true): AnyToolDef {
  return {
    name: "unity_test_script_write",
    description: "Test-only script write used to verify project-map invalidation.",
    inputShape: {},
    requires: ["filesystem"],
    write: true,
    writeTarget: "script",
    async run() {
      return succeeds
        ? ok({ applied: false }, { source: "filesystem" })
        : err("INTERNAL_ERROR", "write failed", { source: "filesystem" });
    },
  };
}

async function writeManifest(manifestPath: string): Promise<void> {
  const manifest: KnowledgeManifest = {
    schemaVersion: KNOWLEDGE_SCHEMA_VERSION,
    generatedAt: 1,
    project: { id: "project:test", path: ".", name: "Test", isUnityProject: true },
    coverage: {
      cap: 1,
      discovered: 0,
      scanned: 0,
      complete: true,
      truncated: false,
      errors: [],
      counts: {
        files: 0,
        firstPartyScripts: 0,
        packageScripts: 0,
        scenes: 0,
        prefabs: 0,
        entities: 0,
        relations: 0,
      },
      scopes: {
        firstParty: { root: "Assets", discovered: 0, scanned: 0, scripts: 0 },
        packages: { root: "Packages", discovered: 0, scanned: 0, scripts: 0 },
      },
    },
    fingerprint: { algorithm: "sha256", source: "test", content: "test" },
    dirty: { value: false, reasons: [] },
  };
  await fs.mkdir(path.dirname(manifestPath), { recursive: true });
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function readDirty(manifestPath: string): Promise<KnowledgeManifest["dirty"]> {
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as KnowledgeManifest;
  return manifest.dirty;
}

function syntheticLargeQuery(): BrainQueryResult {
  const huge = "project-knowledge-evidence ".repeat(320);
  return {
    query: "which systems own project knowledge?",
    generatedAt: 1,
    matchedBy: "text",
    total: 20,
    matches: Array.from({ length: 20 }, (_, matchIndex) => {
      const entity = syntheticEntity(`type:huge-${matchIndex}`, matchIndex, huge);
      return {
        entity,
        score: 100 - matchIndex,
        neighborCount: 8,
        neighbors: Array.from({ length: 8 }, (_, neighborIndex) => {
          const neighbor = syntheticEntity(
            `type:neighbor-${matchIndex}-${neighborIndex}`,
            neighborIndex,
            huge
          );
          return {
            relation: {
              id: `relation:${matchIndex}:${neighborIndex}`,
              kind: "references" as const,
              from: entity.id,
              to: neighbor.id,
              provenance: {
                source: "csharp-text" as const,
                path: `Assets/${huge}/HugeScript${matchIndex}.cs`,
                line: neighborIndex + 1,
                evidence: huge,
              },
              observedAt: 1,
            },
            direction: "outgoing" as const,
            entity: neighbor,
          };
        }),
      };
    }),
  };
}

function syntheticEntity(id: string, index: number, huge: string): KnowledgeEntity {
  return {
    id,
    kind: "type",
    name: `HugeType${index}${huge}`,
    path: `Assets/${huge}/HugeScript${index}.cs`,
    scope: "first-party",
    facts: Array.from({ length: 20 }, (_, factIndex) => ({
      key: `fact-${factIndex}-${huge}`,
      value: huge,
      provenance: {
        source: "csharp-text",
        path: `Assets/${huge}/HugeScript${index}.cs`,
        line: factIndex + 1,
        evidence: `line ${factIndex}: ${huge}`,
        heuristic: factIndex % 2 === 0,
      },
      observedAt: 1,
      confidence: 0.75,
    })),
  };
}

async function copyDirectory(source: string, destination: string): Promise<void> {
  await fs.mkdir(destination, { recursive: true });
  const entries = await fs.readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyDirectory(from, to);
    else if (entry.isFile()) await fs.copyFile(from, to);
  }
}
