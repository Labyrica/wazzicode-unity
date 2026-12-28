import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { allTools, buildContext, createServer, readActionLogResource } from "@uvibe/mcp-server";
import { appendAction, readActions } from "@uvibe/safety";

/** Every byte of a result is context the agent pays for, so results must not grow with the project. */

let project: string;

beforeEach(async () => {
  project = await fs.mkdtemp(path.join(os.tmpdir(), "uvibe-result-size-"));
});

afterEach(async () => {
  await fs.rm(project, { recursive: true, force: true });
});

const context = () => buildContext({ projectPath: project, mock: true });

async function run(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const env = await allTools.find((tool) => tool.name === name)!.run(args as never, context());
  if (!env.ok) throw new Error(env.error.message);
  return env.data;
}

function git(...args: string[]): void {
  execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
}

describe("results on the wire", () => {
  async function callText(name: string): Promise<{ text: string; images: number }> {
    const server = createServer(context());
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const { content } = await client.callTool({ name, arguments: {} }) as {
        content: Array<{ type: string; text?: string }>;
      };
      return { text: content.at(-1)!.text!, images: content.filter((block) => block.type === "image").length };
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  }

  it("sends compact JSON", async () => {
    const { text } = await callText("unity_get_scene_hierarchy");
    expect(text).toBe(JSON.stringify(JSON.parse(text)));
  });

  it("names each captured frame's file once and sends its image only as an image", async () => {
    const { text, images } = await callText("unity_capture_frames");
    const { frames, savedPaths } = JSON.parse(text).data;
    expect(images).toBeGreaterThan(0);
    expect(frames.filter((frame: { returned: boolean }) => frame.returned)).toHaveLength(images);
    expect(frames.every((frame: { savedPath?: string }) => typeof frame.savedPath === "string")).toBe(true);
    expect(savedPaths).toBeUndefined();
    expect(text).not.toContain("base64");
  });
});

describe("project-sized data", () => {
  it("lists a bounded number of changed files, tracked ones first, with exact counts", async () => {
    git("init", "-q");
    await fs.writeFile(path.join(project, "Old Name.cs"), "class Renamed { int a; int b; int c; }\n");
    await fs.writeFile(path.join(project, "Edited.cs"), "class Edited {}\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    git("mv", "Old Name.cs", "New Name.cs");
    await fs.writeFile(path.join(project, "Edited.cs"), "class Edited { int x; }\n");
    await Promise.all(Array.from({ length: 200 }, (_, i) => fs.writeFile(path.join(project, `Texture${i}.png`), "")));

    const status = await run("unity_check_git_status");
    expect(status).toMatchObject({ staged: 1, unstaged: 1, untracked: 200, clean: false, filesOmitted: 152 });
    expect(status.files).toHaveLength(50);
    expect(status.files).toContainEqual({ path: "New Name.cs", status: "R." });
    expect(status.files).toContainEqual({ path: "Edited.cs", status: ".M" });
    expect((await run("unity_orient")).git.files).toHaveLength(50);
  });

  it("reports a rebuilt project map without sending the map", async () => {
    await fs.mkdir(path.join(project, "Assets", "Scripts"), { recursive: true });
    for (let i = 0; i < 60; i++) {
      await fs.writeFile(path.join(project, "Assets", "Scripts", `System${i}.cs`), `public class System${i} {}\n`);
    }
    const result = await run("unity_generate_project_brain");
    expect(result.manifest).toMatchObject({ coverage: expect.any(String), counts: { firstPartyScripts: 60 } });
    expect(result.written.length).toBeGreaterThan(0);
    expect(JSON.stringify(result).length).toBeLessThan(4_000);
  });

  it("clips long arguments in the action log and survives a torn line", async () => {
    const contents = "x".repeat(50_000);
    await appendAction(project, { timestamp: 1, tool: "unity_create_script", args: { path: "Assets/A.cs", contents }, result: "ok" });
    await fs.appendFile(path.join(project, ".unity-vibe", "action_log.jsonl"), '{"timestamp":2,"tool":"unity_cre\n');
    await appendAction(project, { timestamp: 3, tool: "unity_save_scene", result: "ok" });

    expect((await readActions(project)).map((entry) => entry.timestamp)).toEqual([1, 3]);
    const { text } = (await readActionLogResource(context())).contents[0];
    expect(text.length).toBeLessThan(1_000);
    expect(text).toContain("Assets/A.cs");
    expect(text).toContain("(50000 chars)");
  });
});
