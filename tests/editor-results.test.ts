import { describe, expect, it } from "vitest";
import type { BridgeMethod, BridgeResponse, ConsoleLog, SceneHierarchyNode } from "@uvibe/core";
import {
  allTools,
  buildContext,
  createMockBridgeClient,
  readConsoleResource,
  readSceneHierarchyResource,
  type BridgeClient,
} from "@uvibe/mcp-server";

/** Editor answers are shortened for the agent. The prepared answers have the form that the C# package sends. */

type Params = Record<string, unknown>;

/** An Editor that gives the prepared answer and remembers what it was asked. */
function editor(answer: (params: Params) => unknown, calls: Params[] = []): BridgeClient {
  return {
    source: "unity_bridge",
    async call<T>(_method: BridgeMethod, params: Params = {}): Promise<BridgeResponse<T>> {
      calls.push(params);
      return {
        id: "t",
        ok: true,
        result: answer(params) as T,
        error: null,
        meta: { unityVersion: "6000.0.0f1", projectPath: "/project", durationMs: 1 },
      };
    },
    isConnected: async () => true,
    health: async () => null,
  };
}

function context(bridge: BridgeClient) {
  return buildContext({ projectPath: "/project", bridgeOverride: bridge });
}

async function run(name: string, args: Params, bridge: BridgeClient): Promise<any> {
  const env = await allTools.find((tool) => tool.name === name)!.run(args as never, context(bridge));
  if (!env.ok) throw new Error(`${env.error.code}: ${env.error.message}`);
  return env.data;
}

/** Reads a scene as SceneInspector.GetHierarchy does: depth first, until maxNodes (0 is no limit). */
function readScene(roots: SceneHierarchyNode[], params: Params) {
  const cap = Number(params.maxNodes) || Number.POSITIVE_INFINITY;
  let totalObjects = 0;
  let truncated = false;
  const read = (objects: SceneHierarchyNode[], depth: number): SceneHierarchyNode[] => {
    const result: SceneHierarchyNode[] = [];
    for (const { children, components, ...object } of objects) {
      if (totalObjects >= cap) {
        truncated = true;
        break;
      }
      totalObjects++;
      result.push({
        ...object,
        ...(params.includeComponents ? { components } : {}),
        ...(children && depth < Number(params.maxDepth) ? { children: read(children, depth + 1) } : {}),
      });
    }
    return result;
  };
  return { scene: "Assets/Scenes/Level.unity", roots: read(roots, 0), totalObjects, truncated };
}

function object(path: string, components: string[] = [], children: SceneHierarchyNode[] = []): SceneHierarchyNode {
  return {
    name: path.slice(path.lastIndexOf("/") + 1),
    path,
    active: true,
    childCount: children.length,
    components: ["Transform", ...components],
    ...(children.length > 0 ? { children } : {}),
  };
}

function many(count: number, create: (index: number) => SceneHierarchyNode): SceneHierarchyNode[] {
  return Array.from({ length: count }, (_, index) => create(index));
}

describe("unity_get_scene_hierarchy", () => {
  const unity = (roots: SceneHierarchyNode[], calls?: Params[]) => editor((params) => readScene(roots, params), calls);
  const list = (args: Params, roots: SceneHierarchyNode[], calls?: Params[]) =>
    run("unity_get_scene_hierarchy", args, unity(roots, calls));

  const room = (name: string, tiles: number) => object(`/${name}`, [], [
    object(`/${name}/Tiles`, ["Grid"], many(tiles, (i) => object(`/${name}/Tiles/Tile (${i})`, ["SpriteRenderer"]))),
  ]);
  const rooms = [room("Hall", 1_500), room("Attic", 3), object("/Player", ["Rigidbody2D"])];

  it("names what is on each object, and what is inactive or broken", async () => {
    const roots = [
      object("/Player", ["Rigidbody", "PlayerController"], [object("/Player/Socket")]),
      { ...object("/HUD"), components: ["RectTransform", "Canvas"] },
      { ...object("/Old", ["<MissingScript>"]), active: false },
    ];
    const listing = {
      scene: "Assets/Scenes/Level.unity",
      totalObjects: 4,
      objects: [
        "/Player: Rigidbody, PlayerController",
        "/Player/Socket: Transform",
        "/HUD: RectTransform, Canvas",
        "/Old: <MissingScript> (inactive)",
      ],
    };
    expect(await list({}, roots)).toEqual(listing);
    const { contents } = await readSceneHierarchyResource(context(unity(roots)));
    expect(JSON.parse(contents[0].text)).toEqual(listing);
  });

  it("keeps an overview of a large scene: whole branches, those nearest the top first", async () => {
    expect(await list({}, rooms)).toEqual({
      scene: "Assets/Scenes/Level.unity",
      totalObjects: 1_508,
      listed: 8,
      objects: [
        "/Hall: Transform", "/Hall/Tiles: Grid (+1500)", "/Attic: Transform", "/Attic/Tiles: Grid",
        "/Attic/Tiles/Tile (0): SpriteRenderer", "/Attic/Tiles/Tile (1): SpriteRenderer", "/Attic/Tiles/Tile (2): SpriteRenderer",
        "/Player: Rigidbody2D",
      ],
    });
    const flat = many(1_000, (i) => object(`/Bullet (${i})`));
    expect(await list({}, flat)).toMatchObject({ totalObjects: 1_000, listed: 400, unlistedRoots: 600 });
  });

  it("opens a branch by path, and as much of it as maxNodes asks for", async () => {
    const part = await list({ path: "/Hall/Tiles" }, rooms);
    expect(part).toMatchObject({ totalObjects: 1_501, listed: 400 });
    expect(part.objects.slice(0, 2)).toEqual(["/Hall/Tiles: Grid (+1101)", "/Hall/Tiles/Tile (0): SpriteRenderer"]);

    const whole = await list({ path: "/Hall/Tiles", maxNodes: 2_000 }, rooms);
    expect(whole.objects).toHaveLength(1_501);
    expect(whole).not.toHaveProperty("listed");
  });

  it("leads to every object of a large scene in results of at most 32 KB", async () => {
    const roots = [object("/Environment", [], many(40, (i) => object(`/Environment/House (${i})`, ["LODGroup"], many(20, (wall) =>
      object(`/Environment/House (${i})/Wall_Exterior_Damaged (${wall})`, ["MeshFilter", "MeshRenderer", "BoxCollider", "WallDamage"])))))];
    const seen = new Set<string>();
    const open = async (path?: string): Promise<void> => {
      const { objects } = await list({ path }, roots);
      expect(JSON.stringify(objects).length).toBeLessThanOrEqual(32 * 1024 + 1);
      for (const line of objects as string[]) {
        const name = line.split(": ")[0];
        seen.add(name);
        if (name !== path && / \(\+\d+\)$/.test(line)) await open(name);
      }
    };
    await open();
    expect(seen.size).toBe(1 + 40 + 40 * 20);
  });

  it("does not lose the roots after the point where Unity stops reading", async () => {
    const roots = [
      object("/Forest", [], many(6_000, (i) => object(`/Forest/Tree (${i})`))),
      object("/Level", [], [object("/Level/Boss", ["Health"], [object("/Level/Boss/Hand", [], [object("/Level/Boss/Hand/Axe")])])]),
    ];
    const calls: Params[] = [];
    expect(await list({}, roots, calls)).toEqual({
      scene: "Assets/Scenes/Level.unity",
      listed: 4,
      objects: ["/Forest: Transform (+6000)", "/Level: Transform", "/Level/Boss: Health", "/Level/Boss/Hand: Transform (+1)"],
    });
    expect(calls.map(({ maxDepth, maxNodes }) => [maxDepth, maxNodes])).toEqual([[32, 5_000], [2, 0]]);
    expect((await list({ path: "/Level/Boss" }, roots)).objects).toEqual([
      "/Level/Boss: Health", "/Level/Boss/Hand: Transform", "/Level/Boss/Hand/Axe: Transform",
    ]);
  });

  it("counts maxDepth from the object asked for, and lists every object that shares its path", async () => {
    const roots = [
      object("/Enemy", ["Health"], [object("/Enemy/Hand", [], [object("/Enemy/Hand/Sword")])]),
      object("/Enemy", ["Boss"]),
      object("/Enemy Spawner"),
    ];
    expect((await list({ path: "/Enemy", maxDepth: 1 }, roots)).objects).toEqual(["/Enemy: Health", "/Enemy/Hand: Transform (+1)", "/Enemy: Boss"]);
    expect((await list({ path: "/Enemy/Hand", maxDepth: 1 }, roots)).objects).toEqual(["/Enemy/Hand: Transform", "/Enemy/Hand/Sword: Transform"]);
    expect((await list({ detailLevel: "summary" }, roots)).objects).toEqual(["/Enemy", "/Enemy/Hand (+1)", "/Enemy", "/Enemy Spawner"]);
    await expect(list({ path: "/Enemy/Foot" }, roots)).rejects.toThrow("OBJECT_NOT_FOUND: No GameObject at '/Enemy/Foot' in Assets/Scenes/Level.unity.");
  });
});

describe("unity_get_console_logs", () => {
  /** Answers as ConsoleCapture.Read does: the latest entries of a level, oldest first. */
  function readConsole(entries: ConsoleLog[], { level, limit, sinceTimestamp }: Params) {
    const matching = entries.filter(({ type, timestamp }) =>
      timestamp > Number(sinceTimestamp ?? 0) && (level === "all" || (type !== "Log" && (type !== "Warning" || level !== "error"))));
    return { logs: matching.slice(-Number(limit)), truncated: matching.length > Number(limit), bufferSize: entries.length };
  }

  function withConsole(entries: ConsoleLog[]): BridgeClient {
    const mock = createMockBridgeClient();
    const logs = editor((params) => readConsole(entries, params));
    return { ...logs, call: (method, ...rest) => (method === "console.getLogs" ? logs : mock).call(method, ...rest) };
  }

  const cause: ConsoleLog = {
    type: "Error",
    message: "Level data missing",
    stackTrace: "LevelLoader:Start () (at Assets/Scripts/LevelLoader.cs:18)\n",
    timestamp: 1_000,
  };
  const everyFrame = Array.from({ length: 1_999 }, (_, frame): ConsoleLog => ({
    type: "Exception",
    message: "NullReferenceException: Object reference not set to an instance of an object",
    stackTrace: "Player.Update () (at Assets/Scripts/Player.cs:42)\n",
    timestamp: 1_016 + frame * 16,
  }));
  const joined = [cause, { ...everyFrame[0], count: 1_999, lastTimestamp: everyFrame.at(-1)!.timestamp }];

  it("lists an error of every frame once, so that the one before it stays in view", async () => {
    const bridge = withConsole([cause, ...everyFrame]);
    expect(await run("unity_get_console_logs", {}, bridge)).toEqual({ logs: joined, truncated: false, bufferSize: 2_000 });
    const { contents } = await readConsoleResource(context(bridge));
    expect(JSON.parse(contents[0].text).logs).toEqual(joined);
  });

  it("lists the latest different entries, in the order in which they first appeared", async () => {
    const entries = ["A", "B", "C", "A", "D"].map((message, i): ConsoleLog => ({ type: "Log", message, stackTrace: "", timestamp: i + 1 }));
    expect(await run("unity_get_console_logs", { limit: 2 }, withConsole(entries))).toEqual({
      logs: [{ ...entries[0], count: 2, lastTimestamp: 4 }, entries[4]],
      truncated: true,
      bufferSize: 5,
    });
  });

  it("shows the problems of unity_verify the same way, and still counts every error", async () => {
    expect(await run("unity_verify", {}, withConsole([cause, ...everyFrame]))).toMatchObject({
      pass: false,
      consoleReadable: true,
      consoleErrorCount: 2_000,
      problems: joined,
    });
  });
});

describe("unity_reflect", () => {
  const parameter = (type: string, name: string, extra: Params = {}) => ({ name, type, optional: false, params: false, ...extra });
  const method = (returnType: string, name: string, parameters: Array<ReturnType<typeof parameter>>, isStatic = false) => ({
    name,
    returnType,
    static: isStatic,
    parameters,
    signature: `${isStatic ? "static " : ""}${returnType} ${name}(${parameters.map((p) => `${p.type} ${p.name}`).join(", ")})`,
  });
  const property = (type: string, name: string, canWrite = true) => ({ name, type, canRead: true, canWrite, static: false });
  const rigidbody = {
    name: "Rigidbody",
    fullName: "UnityEngine.Rigidbody",
    namespace: "UnityEngine",
    kind: "class",
    assembly: "UnityEngine.PhysicsModule",
    baseType: "UnityEngine.Component",
    interfaces: [],
    isAbstract: false,
    methods: [
      method("void", "AddForce", [parameter("Vector3", "force"), parameter("ForceMode", "mode", { optional: true })]),
      method("void", "AddForce", [parameter("Vector3", "force")]),
      method("bool", "SweepTest", [parameter("Vector3", "direction"), parameter("RaycastHit&", "hitInfo")]),
    ],
    properties: [property("float", "mass"), property("Vector3", "worldCenterOfMass", false)],
    fields: [] as unknown[],
  };
  const getType = (type: typeof rigidbody, calls?: Params[]) => editor(({ limit }) => ({
    ...type,
    methods: type.methods.slice(0, Number(limit)),
    properties: type.properties.slice(0, Number(limit)),
    fields: type.fields.slice(0, Number(limit)),
  }), calls);

  it("lists the members of a type as C# declares them", async () => {
    expect(await run("unity_reflect", { action: "get_type", type: "Rigidbody" }, getType(rigidbody))).toEqual({
      type: "class UnityEngine.Rigidbody : UnityEngine.Component",
      assembly: "UnityEngine.PhysicsModule",
      methods: [
        "void AddForce(Vector3 force, ForceMode mode = …)",
        "void AddForce(Vector3 force)",
        "bool SweepTest(Vector3 direction, RaycastHit& hitInfo)",
      ],
      properties: ["float mass { get; set; }", "Vector3 worldCenterOfMass { get; }"],
      fields: [],
    });
    const constants = ["Force", "Impulse"].map((name) => ({ name, type: "ForceMode", static: true, const: true }));
    const forceMode = { ...rigidbody, fullName: "UnityEngine.ForceMode", kind: "enum", methods: [], properties: [], fields: constants };
    expect((await run("unity_reflect", { action: "get_type", type: "ForceMode" }, getType(forceMode))).fields).toEqual(["Force", "Impulse"]);
  });

  it("names the lists that were cut, which Unity does not", async () => {
    const calls: Params[] = [];
    const cut = await run("unity_reflect", { action: "get_type", type: "Rigidbody", limit: 2 }, getType(rigidbody, calls));
    expect(cut).toMatchObject({ truncated: ["methods"] });
    expect(cut.methods).toHaveLength(2);
    expect(cut.properties).toHaveLength(2);
    await run("unity_reflect", { action: "get_type", type: "Rigidbody" }, getType(rigidbody, calls));
    expect(calls.map(({ limit }) => limit)).toEqual([3, 201]);
  });

  it("gives every overload of a member, and each type found with its assembly", async () => {
    const max = {
      type: "UnityEngine.Mathf",
      member: "Max",
      methods: [
        method("float", "Max", [parameter("float", "a"), parameter("float", "b")], true),
        method("float", "Max", [parameter("Single[]", "values", { params: true })], true),
      ],
      properties: [],
      fields: [],
    };
    expect(await run("unity_reflect", { action: "get_member", type: "Mathf", member: "Max" }, editor(() => max))).toEqual({
      type: "UnityEngine.Mathf",
      member: "Max",
      methods: ["static float Max(float a, float b)", "static float Max(params Single[] values)"],
      properties: [],
      fields: [],
    });

    const { name, fullName, namespace, kind, assembly } = rigidbody;
    const found = { query: "body", scope: "all", matchCount: 1, types: [{ name, fullName, namespace, kind, assembly }], truncated: true };
    expect(await run("unity_reflect", { action: "search", query: "body", limit: 1 }, editor(() => found))).toEqual({
      types: ["class UnityEngine.Rigidbody (UnityEngine.PhysicsModule)"],
      truncated: true,
    });
  });

  it("sends no limit it was not given, because packages up to 0.7.2 find nothing with a limit of 0", async () => {
    const calls: Params[] = [];
    await run("unity_reflect", { action: "search", query: "body" }, editor(() => ({ types: [], truncated: false }), calls));
    expect(calls.map(({ limit }) => limit)).toEqual([undefined]);
  });
});
