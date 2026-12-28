import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { allTools, buildContext, createServer, type BridgeClient } from "@uvibe/mcp-server";
import { ok, type BridgeMethod, type BridgeResponse } from "@uvibe/core";
import { executeTool } from "../packages/mcp-server/src/execute.js";
import { needsProjectLock } from "../packages/mcp-server/src/annotations.js";
import type { AnyToolDef } from "../packages/mcp-server/src/registry.js";

/**
 * Several agents share one live Editor. Everything that changes the project or the Editor runs one
 * call at a time, a batch counts as one call, and reading never waits.
 */

let project: string;

beforeEach(async () => {
  project = await fs.mkdtemp(path.join(os.tmpdir(), "uvibe-parallel-"));
});

afterEach(async () => {
  await fs.rm(project, { recursive: true, force: true });
});

type Reply = unknown | Promise<unknown>;

/** An Editor that records when each call starts and ends, so interleaving is visible. */
function recordingBridge(events: string[], replies: Record<string, () => Reply> = {}): BridgeClient {
  return {
    source: "unity_bridge",
    async call<T>(method: BridgeMethod): Promise<BridgeResponse<T>> {
      events.push(`${method}:start`);
      const result = replies[method] ? await replies[method]() : await delay(5).then(() => ({}));
      events.push(`${method}:end`);
      return {
        id: "t",
        ok: true,
        result: result as T,
        error: null,
        meta: { unityVersion: "6000.0.0f1", projectPath: project, durationMs: 1 },
      };
    },
    isConnected: async () => true,
    health: async () => null,
  };
}

/** An Editor that stays busy with one method until `finish` is called. */
function busyBridge(method: string, events: string[] = []) {
  let finish = (): void => undefined;
  const finished = new Promise<object>((resolve) => { finish = () => resolve({}); });
  return {
    bridge: recordingBridge(events, { [method]: () => finished }),
    started: () => until(() => events.includes(`${method}:start`)),
    finish,
  };
}

function tool(name: string): AnyToolDef {
  return allTools.find((candidate) => candidate.name === name)!;
}

function context(bridge: BridgeClient) {
  return buildContext({ projectPath: project, bridgeOverride: bridge });
}

const setName = { tool: "unity_create_gameobject", args: { name: "Enemy" } };
const saveScene = { tool: "unity_save_scene", args: {} };

describe("one project, several agents", () => {
  it("tells the client that a call waits, and when it runs", async () => {
    const busy = busyBridge("edit.saveScene");
    const holder = executeTool(tool("unity_save_scene"), {}, context(busy.bridge));
    await busy.started();
    const messages: string[] = [];
    const waiting = executeTool(tool("unity_create_gameobject"), { name: "Enemy" }, {
      ...context(recordingBridge([])),
      onProgress: (update) => messages.push(update.message),
    });
    await until(() => messages.length > 0);
    expect(messages).toEqual(["waiting for another operation on this project to finish…"]);
    busy.finish();
    await Promise.all([holder, waiting]);
    expect(messages[1]).toBe("running unity_create_gameobject…");
  });

  it("runs parallel writes one at a time", async () => {
    const events: string[] = [];
    const ctx = context(recordingBridge(events));
    await Promise.all([
      executeTool(tool("unity_create_gameobject"), { name: "A" }, ctx),
      executeTool(tool("unity_save_scene"), {}, ctx),
      executeTool(tool("unity_create_gameobject"), { name: "B" }, ctx),
    ]);
    expect(events).toEqual([
      "edit.createGameObject:start", "edit.createGameObject:end",
      "edit.saveScene:start", "edit.saveScene:end",
      "edit.createGameObject:start", "edit.createGameObject:end",
    ]);
  });

  it("keeps other writes and scene switches out of a running batch", async () => {
    const events: string[] = [];
    const ctx = context(recordingBridge(events));
    const batch = executeTool(tool("unity_batch"), { operations: [setName, setName, saveScene] }, ctx);
    const others = [
      executeTool(tool("unity_open_scene"), { scenePath: "Assets/Other.unity" }, ctx),
      executeTool(tool("unity_save_scene"), {}, ctx),
    ];
    const [result] = await Promise.all([batch, ...others]);

    expect(result.ok && (result.data as { allOk: boolean }).allOk).toBe(true);
    expect(events.filter((event) => event.endsWith(":start"))).toEqual([
      "edit.createGameObject:start", "edit.createGameObject:start", "edit.saveScene:start",
      "scene.open:start",
      "edit.saveScene:start",
    ]);
  });

  it("answers PROJECT_BUSY with the holder when the wait runs out", async () => {
    const { bridge, started, finish } = busyBridge("edit.saveScene");
    const ctx = context(bridge);
    const slow = executeTool(tool("unity_save_scene"), {}, ctx);
    await started();
    const busy = await executeTool(tool("unity_create_gameobject"), { name: "A" }, ctx, {
      writeLock: { timeoutMs: 60 },
    });
    expect(busy.ok).toBe(false);
    if (!busy.ok) {
      expect(busy.error.code).toBe("PROJECT_BUSY");
      expect(busy.error.message).toContain("unity_save_scene");
      expect(busy.error.details?.holder).toMatchObject({ operation: "unity_save_scene", pid: process.pid });
    }
    finish();
    expect((await slow).ok).toBe(true);
  });

  it("lets reads, and batches made only of reads, through while a write is running", async () => {
    const { bridge, started, finish } = busyBridge("edit.saveScene");
    const ctx = context(bridge);
    const slow = executeTool(tool("unity_save_scene"), {}, ctx);
    await started();
    const read = { tool: "unity_get_open_scenes", args: {} };
    const results = await Promise.all([
      executeTool(tool("unity_get_open_scenes"), {}, ctx),
      executeTool(tool("unity_batch"), { operations: [read, read] }, ctx),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    finish();
    await slow;
  });

  it("does not let a second verification collide with the first one's test run", async () => {
    let running = false;
    const ctx = context(recordingBridge([], {
      "asset.refresh": () => compileStatus,
      "compile.await": () => compileStatus,
      "console.getLogs": () => ({ logs: [], truncated: false, bufferSize: 0 }),
      "test.run": () => {
        // The bridge refuses a second run while one is executing.
        if (running) throw new Error("a test run is still executing");
        running = true;
        return { runId: "run-1", state: "running" };
      },
      "test.await": async () => {
        await delay(20);
        running = false;
        return { runId: "run-1", state: "completed", passed: 1, failed: 0, total: 1, settled: true, results: [] };
      },
    }));
    const verdicts = await Promise.all([
      executeTool(tool("unity_verify"), {}, ctx),
      executeTool(tool("unity_verify"), {}, ctx),
    ]);
    expect(verdicts.map((env) => env.ok && (env.data as { pass: boolean }).pass)).toEqual([true, true]);
  });

  it("holds nothing in mock mode", async () => {
    const ctx = buildContext({ projectPath: project, mock: true });
    expect((await executeTool(tool("unity_save_scene"), {}, ctx)).ok).toBe(true);
    await expect(fs.access(path.join(project, ".unity-vibe"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("locks every tool that is not read-only, apart from the documented exceptions", () => {
    const readers = ["unity_orient", "unity_read_script", "unity_get_scene_hierarchy", "unity_capture_game_view", "unity_wait_for_compile"];
    for (const name of readers) expect(needsProjectLock(tool(name)), name).toBe(false);
    const unlocked = allTools.filter((candidate) => candidate.write && !needsProjectLock(candidate));
    expect(unlocked.map((candidate) => candidate.name)).toEqual(["unity_install_editor"]);
  });
});

const compileStatus = { isCompiling: false, hasErrors: false, errorCount: 0, warningCount: 0, settled: true };

describe("cancelled calls", () => {
  async function connect(bridge: BridgeClient) {
    const server = createServer(context(bridge));
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    return { client, close: () => Promise.all([client.close(), server.close()]) };
  }

  it("never reaches Unity with a write that was cancelled while it waited", async () => {
    const events: string[] = [];
    const { bridge, started, finish } = busyBridge("edit.saveScene", events);
    const { client, close } = await connect(bridge);
    try {
      const slow = client.callTool({ name: "unity_save_scene", arguments: {} });
      await started();
      const caller = new AbortController();
      const waiting = client.callTool(
        { name: "unity_create_gameobject", arguments: { name: "A" } },
        undefined,
        { signal: caller.signal }
      );
      await delay(20);
      caller.abort();
      await expect(waiting).rejects.toThrow();
      finish();
      await slow;
      await client.callTool({ name: "unity_open_scene", arguments: { scenePath: "Assets/A.unity" } });
      expect(events.some((event) => event.startsWith("edit.createGameObject"))).toBe(false);
    } finally {
      await close();
    }
  });

  it("releases the project when a long verification is cancelled", async () => {
    const events: string[] = [];
    const { client, close } = await connect(recordingBridge(events, {
      "asset.refresh": () => compileStatus,
      "compile.await": () => new Promise(() => undefined),
    }));
    try {
      const caller = new AbortController();
      const verify = client.callTool({ name: "unity_verify", arguments: {} }, undefined, { signal: caller.signal });
      await until(() => events.includes("compile.await:start"));
      caller.abort();
      await expect(verify).rejects.toThrow();
      const next = await client.callTool({ name: "unity_create_gameobject", arguments: { name: "A" } });
      expect(next.isError).toBe(false);
    } finally {
      await close();
    }
  });

  it("stops a batch between two operations", async () => {
    let ran = 0;
    const caller = new AbortController();
    const step: AnyToolDef = {
      name: "unity_test_step",
      description: "test",
      inputShape: {},
      requires: [],
      async run() {
        ran++;
        caller.abort();
        return ok({}, { source: "unity_bridge" });
      },
    };
    const ctx = { ...context(recordingBridge([])), tools: [step], signal: caller.signal };
    await expect(
      executeTool(tool("unity_batch"), { operations: [{ tool: step.name }, { tool: step.name }] }, ctx)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(ran).toBe(1);
  });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await delay(5);
  }
}
