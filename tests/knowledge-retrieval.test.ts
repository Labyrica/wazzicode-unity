import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { allTools, buildContext } from "@uvibe/mcp-server";
import { generateBrain, queryBrain } from "@uvibe/project-brain";

const FIXTURE = path.resolve("tests/fixtures/sample-unity-project");

describe("project knowledge retrieval", () => {
  it("ranks the first-party owner for natural saving questions without hiding packages", async () => {
    await withFixture(async (projectPath) => {
      await writeProjectFile(
        projectPath,
        "Assets/Scripts/Save/SaveManager.cs",
        "public static class SaveManager { public static void SaveGame() {} public static void LoadGame() {} }\n",
      );
      await writeProjectFile(
        projectPath,
        "Packages/com.example.save/Runtime/SavePackage.cs",
        "public class SavePackage {}\n",
      );
      for (let index = 0; index < 24; index++) {
        await writeProjectFile(
          projectPath,
          `Assets/Plugins/Vendor/InputActionSetHandle${index}.cs`,
          `public class InputActionSetHandle${index} {}\n`,
        );
      }
      await generateBrain({ projectPath, write: true });

      for (const query of ["what handles saving?", "where is save data persisted?"]) {
        const result = await queryBrain(projectPath, { query, limit: 10 });
        expect(result.matches[0]?.entity.name).toBe("SaveManager");
        expect(result.matches[0]?.entity.kind).toBe("type");
        expect(result.matches[0]?.entity.scope).toBe("first-party");
        expect(result.matches.slice(0, 5).some((match) => match.entity.name.includes("Handle"))).toBe(false);
      }

      const packageResult = await queryBrain(projectPath, {
        query: "package com.example.save",
        limit: 5,
      });
      expect(packageResult.matches[0]?.entity.kind).toBe("package");
      expect(packageResult.matches[0]?.entity.name).toBe("com.example.save");
    });
  });

  it("returns every script contained by a matching module without package-token noise", async () => {
    await withFixture(async (projectPath) => {
      await writeProjectFile(
        projectPath,
        "Assets/Scripts/Combat/AttackResolver.cs",
        "public class AttackResolver {}\n",
      );
      await writeProjectFile(
        projectPath,
        "Assets/Scripts/Combat/DamageResolver.cs",
        "public class DamageResolver {}\n",
      );
      await generateBrain({ projectPath, write: true });

      const result = await queryBrain(projectPath, { query: "scripts in the combat module" });
      expect(result.matches.map((match) => match.entity.name)).toEqual([
        "AttackResolver",
        "DamageResolver",
      ]);
      expect(result.matches.every((match) => match.entity.kind === "script")).toBe(true);
      expect(result.matches.every((match) => match.entity.scope === "first-party")).toBe(true);
    });
  });

  it("returns complete derived sets and neighbor evidence through twenty relationships", async () => {
    await withFixture(async (projectPath) => {
      const derivedNames = Array.from({ length: 12 }, (_, index) => `DerivedAsset${index}`);
      await writeProjectFile(
        projectPath,
        "Assets/Scripts/DerivedAssets.cs",
        `${derivedNames.map((name) => `public class ${name} : ScriptableObject {}`).join("\n")}\n`,
      );
      await generateBrain({ projectPath, write: true });

      const result = await queryBrain(projectPath, {
        query: "types derived from ScriptableObject",
        kinds: ["type"],
      });
      expect(result.matches).toHaveLength(13);
      expect(result.matches.map((match) => match.entity.name)).toEqual(
        expect.arrayContaining([...derivedNames, "WeaponData"]),
      );

      const base = await queryBrain(projectPath, {
        query: "ScriptableObject",
        kinds: ["type"],
        limit: 1,
      });
      expect(base.matches[0]?.entity.name).toBe("ScriptableObject");
      expect(base.matches[0]?.neighbors.filter((neighbor) => neighbor.relation.kind === "derives"))
        .toHaveLength(13);
    });
  });

  it("returns every direct dependency when the bounded set fits", async () => {
    await withFixture(async (projectPath) => {
      const dependencyNames = Array.from({ length: 12 }, (_, index) => `Dependency${index}`);
      await writeProjectFile(
        projectPath,
        "Assets/Scripts/DependencyGraph.cs",
        [
          ...dependencyNames.map((name) => `public class ${name} {}`),
          "public class Central",
          "{",
          ...dependencyNames.map((name, index) => `    private ${name} dependency${index};`),
          "}",
          "",
        ].join("\n"),
      );
      await generateBrain({ projectPath, write: true });

      const result = await queryBrain(projectPath, {
        query: "Central dependencies",
        kinds: ["type"],
      });
      expect(result.matches).toHaveLength(dependencyNames.length);
      expect(result.matches.map((match) => match.entity.name)).toEqual(
        expect.arrayContaining(dependencyNames),
      );
    });
  });

  it("keeps late runtime methods searchable and ranks them above editor and test helpers", async () => {
    await withFixture(async (projectPath) => {
      const fields = Array.from({ length: 300 }, (_, index) => `    private int field${index};`);
      await writeProjectFile(
        projectPath,
        "Assets/Scripts/TargetSpawnProfile.cs",
        "public class TargetSpawnProfile { public class SpawnEvent {} public SpawnEvent[] events; }\n",
      );
      await writeProjectFile(
        projectPath,
        "Assets/Scripts/SpawnPoints.cs",
        "public class SpawnPoint {}\npublic class SpawnZone {}\n",
      );
      await writeProjectFile(
        projectPath,
        "Assets/Scripts/Managers/LevelManager.cs",
        [
          "public class LevelManager",
          "{",
          ...fields,
          "    private TargetSpawnProfile spawnProfile;",
          "    private TargetSpawnProfile.SpawnEvent currentEvent;",
          "    private SpawnPoint spawnPoint;",
          "    private SpawnZone activeZone;",
          "    private void SpawnScheduledTargets() {}",
          "    private void LogAuthoredSpawnRetry() {}",
          "    private void SpawnTargetInZone() {}",
          "}",
          "",
        ].join("\n"),
      );
      await writeProjectFile(
        projectPath,
        "Assets/Editor/LevelManagerSpawnTests.cs",
        "public class LevelManagerSpawnTests { public void ScheduledSpawnRetriesSafePointInActiveZone() {} }\n",
      );
      await writeProjectFile(
        projectPath,
        "Assets/Editor/TargetSpawnProfileEditorWindow.cs",
        "public class TargetSpawnProfileEditorWindow { public void DrawSpawnEventSchedule() {} }\n",
      );
      await generateBrain({ projectPath, write: true });

      for (const query of [
        "What handles scheduled target spawn events, including retrying until a safe point in an active zone?",
        "Which runtime type consumes TargetSpawnProfile SpawnEvent schedules and retries a safe point in the active zone?",
        "LevelManager SpawnTargetsOnSchedule",
      ]) {
        const result = await queryBrain(projectPath, { query, limit: 8 });
        expect(
          result.matches[0]?.entity.name,
          `${query}: ${result.matches.map((match) => `${match.score}:${match.entity.name}`).join(", ")}`,
        ).toBe("LevelManager");
        expect(result.matches[0]?.entity.facts).toEqual(expect.arrayContaining([
          expect.objectContaining({
            key: "memberSignature",
            value: "private void SpawnScheduledTargets()",
          }),
          expect.objectContaining({ key: "memberSignatureCount", value: 307 }),
          expect.objectContaining({ key: "memberSignaturesTruncated", value: true }),
        ]));
      }
    });
  });
});

describe("questions about types and their users", () => {
  let projectPath: string;

  beforeAll(async () => {
    projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "uvibe-knowledge-relations-"));
    const files: Record<string, string> = {
      "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 6000.0.30f1\n",
      "ProjectSettings/ProjectSettings.asset": "PlayerSettings:\n  productName: Courier\n",
      "Assets/Actors/Enemy.cs": csharp("abstract class Enemy : MonoBehaviour, IDamageable", ["public virtual void Attack() {}"], "Game.Actors"),
      "Assets/Actors/Drone.cs": csharp("class Drone : Enemy", ["enum State { Idle, Chasing }", "State state;"], "Game.Actors"),
      "Assets/Actors/Boss/EliteDrone.cs": csharp("class EliteDrone : Drone", ["public Loot loot;"], "Game.Actors"),
      "Assets/Actors/IDamageable.cs": "public interface IDamageable { void Damage(int amount); }\n",
      "Assets/Items/Loot.cs": csharp("partial class Loot : ScriptableObject", ["public int value;"]),
      "Assets/Items/Loot.Rolls.cs": csharp("partial class Loot", ["public int Roll() => value;"]),
      "Assets/Items/Chest.cs": csharp("class Chest : MonoBehaviour", ["enum State { Closed, Open }", "State state;", "public Loot loot;"]),
      "Assets/Core/SaveManager.cs": csharp("class SaveManager", ["public void SaveGame(int slot) {}", "public bool LoadGame(int slot) => true;"]),
      "Assets/Player/PlayerController.cs": csharp("class PlayerController : MonoBehaviour", [
        "[SerializeField] private float speed = 7.5f;",
        "private SaveManager saves;",
        "public void Jump()\n    {\n    }",
        "private void Land() { saves.SaveGame(1); }",
      ], "Game.Player"),
      "Assets/Player/PlayerHud.cs": csharp("class PlayerHud : MonoBehaviour", ["public PlayerController player;"], "Game.Player"),
      ...Object.fromEntries(Array.from({ length: 30 }, (_, index) =>
        [`Assets/Shops/Shop${index}.cs`, csharp(`class Shop${index}`, ["public PlayerWallet wallet;"])])),
      "Assets/Shops/PlayerWallet.cs": csharp("class PlayerWallet", ["public int coins;"]),
      "Assets/Ui/HotbarPanel.cs": csharp("class HotbarPanel", ["public int slot;"]),
    };
    for (const [file, contents] of Object.entries(files)) await writeProjectFile(projectPath, file, contents);
    await generateBrain({ projectPath });
  });

  afterAll(async () => {
    await fs.rm(projectPath, { recursive: true, force: true });
  });

  const ask = async (query: string): Promise<any> => {
    const tool = allTools.find((candidate) => candidate.name === "unity_query_project_brain")!;
    const env = await tool.run({ query } as never, buildContext({ mock: true, projectPath }));
    if (!env.ok) throw new Error(env.error.message);
    return env.data;
  };
  const names = async (query: string) => {
    const { matchedBy, matches } = await queryBrain(projectPath, { query });
    return [matchedBy, ...matches.map(({ entity }) => entity.name)];
  };

  it("lists every subtype, direct ones first, however the question is put", async () => {
    for (const question of [
      "types derived from Enemy", "classes extending Enemy", "Which classes derive from Enemy?", "subclasses of Enemy",
      "what extends the Enemy class", "scripts that inherit from Game.Actors.Enemy",
    ]) {
      expect(await names(question), question).toEqual(["relations", "Drone", "EliteDrone"]);
    }
    expect(await names("what implements IDamageable")).toEqual(["relations", "Enemy", "Drone", "EliteDrone"]);
  });

  it("lists every user of a type, also of a partial one", async () => {
    for (const question of ["PlayerController dependents", "what uses PlayerController?", "Where is the PlayerController class used?"]) {
      expect(await names(question), question).toEqual(["relations", "PlayerHud"]);
    }
    expect(await names("Loot dependents")).toEqual(["relations", "EliteDrone", "Chest"]);
    expect(await names("who references Chest")).toEqual(["relations"]);

    const { matches, omitted } = await ask("what uses PlayerWallet?");
    expect(matches).toHaveLength(30);
    expect(omitted).toBeUndefined();
  });

  it("searches the text, and says so, when the graph cannot tell", async () => {
    // Nothing has the name.
    expect((await names("types derived from Enemies")).slice(0, 2)).toEqual(["text", "Enemy"]);
    expect((await names("Save dependents")).slice(0, 2)).toEqual(["text", "SaveManager"]);
    // Two different types have it, so a mention of it is not linked to either.
    expect((await names("State dependents")).slice(0, 3)).toEqual(["text", "State", "State"]);
  });

  it("leaves out what only shares a word with the question next to a good answer", async () => {
    expect((await names("save manager slot"))[1]).toBe("SaveManager");
    expect(await names("save manager slot")).not.toContain("HotbarPanel");
    expect(await names("hotbar slot")).toContain("HotbarPanel");
  });

  it("shows what a class declares and who uses it, and repeats nothing", async () => {
    const { matchedBy, matches } = await ask("PlayerController");
    expect(matchedBy).toBe("text");
    expect(matches[0]).toEqual({
      score: expect.any(Number),
      entity: {
        kind: "type",
        name: "PlayerController",
        path: "Assets/Player/PlayerController.cs",
        line: 3,
        qualifiedName: "Game.Player.PlayerController",
        extends: ["MonoBehaviour"],
      },
      facts: [
        { key: "memberSignature", value: "private float speed", line: 5, evidence: "[SerializeField] private float speed = 7.5f;" },
        { key: "memberSignature", value: "private SaveManager saves", line: 6 },
        { key: "memberSignature", value: "public void Jump()", line: 7 },
      ],
      factCount: 4,
      neighbors: [
        { relation: "references", direction: "incoming", line: 5, entity: { kind: "type", name: "PlayerHud", path: "Assets/Player/PlayerHud.cs" } },
        { relation: "references", direction: "outgoing", line: 6, entity: { kind: "type", name: "SaveManager", path: "Assets/Core/SaveManager.cs" } },
      ],
    });
    // The class says everything its script would.
    expect(matches.some((match: { entity: { kind: string } }) => match.entity.kind === "script")).toBe(false);
  });

  it("answers from the graph with one short row per entry", async () => {
    expect(await ask("EliteDrone dependencies")).toEqual({
      matchedBy: "relations",
      matches: [
        {
          entity: { kind: "type", name: "Drone", path: "Assets/Actors/Drone.cs", line: 3, qualifiedName: "Game.Actors.Drone", extends: ["Enemy"] },
          relation: "derives",
          path: "Assets/Actors/Boss/EliteDrone.cs",
          line: 3,
        },
        {
          entity: { kind: "type", name: "Loot", path: "Assets/Items/Loot.cs", line: 1, extends: ["ScriptableObject"] },
          relation: "references",
          path: "Assets/Actors/Boss/EliteDrone.cs",
          line: 5,
        },
      ],
    });
  });
});

function csharp(declaration: string, members: string[], namespace?: string): string {
  return [
    ...(namespace ? [`namespace ${namespace};`, ""] : []),
    `public ${declaration}`,
    "{",
    ...members.map((member) => `    ${member}`),
    "}",
    "",
  ].join("\n");
}

async function withFixture(run: (projectPath: string) => Promise<void>): Promise<void> {
  const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "uvibe-knowledge-retrieval-"));
  try {
    await copyDirectory(FIXTURE, projectPath);
    await run(projectPath);
  } finally {
    await fs.rm(projectPath, { recursive: true, force: true });
  }
}

async function writeProjectFile(projectPath: string, relativePath: string, contents: string): Promise<void> {
  const destination = path.join(projectPath, relativePath);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, contents, "utf8");
}

async function copyDirectory(source: string, destination: string): Promise<void> {
  await fs.mkdir(destination, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyDirectory(from, to);
    else if (entry.isFile()) await fs.copyFile(from, to);
  }
}
