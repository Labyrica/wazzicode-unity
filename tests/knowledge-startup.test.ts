import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startMcpServer } from "@uvibe/mcp-server";
import {
  ensureBrainCurrent,
  generateBrain,
  readKnowledgeBase,
  readKnowledgeOverview,
  withKnowledgeProjectLock,
} from "@uvibe/project-brain";

/** Every agent turn starts a server, and several agents query one map; neither may wait on a rescan. */

const FIXTURE = path.resolve("tests/fixtures/sample-unity-project");
let project: string;

beforeEach(async () => {
  project = await fs.mkdtemp(path.join(os.tmpdir(), "uvibe-startup-"));
  await fs.cp(FIXTURE, project, { recursive: true });
});

afterEach(async () => {
  await fs.rm(project, { recursive: true, force: true });
});

async function addScript(name: string): Promise<void> {
  await fs.writeFile(path.join(project, "Assets", "Scripts", `${name}.cs`), `public class ${name} {}\n`);
}

/** Hold the map's lock, as a process in the middle of a scan does. Resolves once it is held. */
async function holdMap(): Promise<() => Promise<void>> {
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let finished = Promise.resolve();
  await new Promise<void>((begun) => {
    finished = withKnowledgeProjectLock(project, () => {
      begun();
      return released;
    });
  });
  return () => {
    release();
    return finished;
  };
}

async function mappedTypes(): Promise<string[]> {
  return (await readKnowledgeBase(project))?.entities.filter((entity) => entity.kind === "type").map((entity) => entity.name) ?? [];
}

describe("server startup", () => {
  it("answers the handshake from the stored map while another process updates it, then catches up", async () => {
    await generateBrain({ projectPath: project });
    await addScript("AddedBetweenTurns");
    const release = await holdMap();

    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await startMcpServer({ mock: true, projectPath: project }, serverTransport);
    await client.connect(clientTransport);
    try {
      expect(client.getInstructions()).toContain("PROJECT MAP (generated)");
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      expect(await mappedTypes()).not.toContain("AddedBetweenTurns");

      await release();
      await expect.poll(mappedTypes, { timeout: 5_000 }).toContain("AddedBetweenTurns");
    } finally {
      await release();
      await client.close();
    }
  });

  it("starts without a map and builds the first one in the background", async () => {
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await startMcpServer({ mock: true, projectPath: project }, serverTransport);
    await client.connect(clientTransport);
    try {
      expect(client.getInstructions()).not.toContain("PROJECT MAP");
      await expect.poll(mappedTypes, { timeout: 5_000 }).not.toEqual([]);
    } finally {
      await client.close();
    }
  });
});

describe("the stored map", () => {
  it("gives an overview that matches the whole map", async () => {
    for (const directory of ["Zeta", "Alpha/Inner", "Beta"]) {
      await fs.mkdir(path.join(project, "Assets", directory), { recursive: true });
      await fs.writeFile(path.join(project, "Assets", directory, "Thing.cs"), "public class Thing {}\n");
    }
    await fs.mkdir(path.join(project, "Packages", "com.example.embedded", "Runtime"), { recursive: true });
    await fs.writeFile(path.join(project, "Packages", "com.example.embedded", "Runtime", "Pkg.cs"), "public class Pkg {}\n");
    const { knowledgeBase } = await generateBrain({ projectPath: project });
    const modules = knowledgeBase.entities
      .filter((entity) => entity.kind === "module" && entity.scope === "first-party")
      .map((entity) => entity.name);
    expect(modules.length).toBeGreaterThan(3);
    expect(await readKnowledgeOverview(project, 3)).toEqual({
      manifest: knowledgeBase.manifest,
      modules: modules.slice(0, 3),
    });
    expect((await readKnowledgeOverview(project, 100))?.modules).toEqual(modules);
  });

  it("has no overview before the first scan", async () => {
    expect(await readKnowledgeOverview(project, 8)).toBeNull();
  });

  it("stays valid when git checks it out with Windows line endings", async () => {
    await generateBrain({ projectPath: project });
    for (const name of ["entities.jsonl", "relations.jsonl"]) {
      const file = path.join(project, ".unity-vibe", "knowledge", name);
      await fs.writeFile(file, (await fs.readFile(file, "utf8")).replaceAll("\n", "\r\n"));
    }
    expect((await readKnowledgeBase(project))?.entities.length).toBeGreaterThan(0);
  });
});

describe("concurrent freshness checks", () => {
  it("share one scan while they wait, and still see every change made before the call", async () => {
    const release = await holdMap();
    const first = ensureBrainCurrent(project);
    await addScript("AddedWhileQueued");
    const second = ensureBrainCurrent(project);
    expect(second).toBe(first);
    await release();
    const names = (await second).knowledgeBase.entities.map((entity) => entity.name);
    expect(names).toContain("AddedWhileQueued");

    for (let round = 0; round < 5; round++) {
      const running = ensureBrainCurrent(project);
      await addScript(`AddedInRound${round}`);
      const { knowledgeBase } = await ensureBrainCurrent(project);
      expect(knowledgeBase.entities.map((entity) => entity.name)).toContain(`AddedInRound${round}`);
      await running;
    }
  });

  it("start over after a failed one", async () => {
    await fs.writeFile(path.join(project, ".unity-vibe"), "not a directory");
    await expect(ensureBrainCurrent(project)).rejects.toThrow();
    await fs.rm(path.join(project, ".unity-vibe"));
    expect((await ensureBrainCurrent(project)).knowledgeBase.entities.length).toBeGreaterThan(0);
  });
});
