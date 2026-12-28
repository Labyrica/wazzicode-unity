import { z } from "zod";
import { ToolContext, ToolDef } from "../registry.js";
import { BRIDGE_METHODS, bridgeCall, err } from "./_helpers.js";
import { SceneHierarchy, SceneHierarchyNode, ToolEnvelope } from "@uvibe/core";

const DEFAULT_LISTED_OBJECTS = 400;
/** Beyond this the agent pays more context for the rest of the list than for reading one branch at a time. */
const DEFAULT_LIST_CHARS = 32 * 1024;
/** Reading a larger scene in one go would hold up the Editor at every call. */
const MAX_OBJECTS_READ = 5_000;
const MAX_DEPTH = 64;

const InputShape = {
  scenePath: z.string().optional().describe("Path of a loaded scene (e.g. Assets/Scenes/Main.unity). Defaults to the prefab open in prefab mode, otherwise the active scene."),
  path: z.string().optional().describe("List only this GameObject and what is below it, by hierarchy path."),
  detailLevel: z.enum(["summary", "normal", "full"]).optional().describe("summary: only the top two levels, without components."),
  maxDepth: z.number().int().min(1).max(MAX_DEPTH).optional().describe("Levels to list below the roots, or below path."),
  includeComponents: z.boolean().optional(),
  maxNodes: z.number().int().min(1).optional().describe(`Most objects to list, those nearest the top first. Default ${DEFAULT_LISTED_OBJECTS}.`),
};
type HierarchyArgs = z.infer<z.ZodObject<typeof InputShape>>;

export interface HierarchyListing {
  scene: string;
  /** Left out when Unity did not read every level. */
  totalObjects?: number;
  /** Only when it is not all of them. */
  listed?: number;
  unlistedRoots?: number;
  objects: string[];
}

export const unityGetSceneHierarchy: ToolDef<typeof InputShape, HierarchyListing> = {
  name: "unity_get_scene_hierarchy",
  description:
    "Lists the GameObjects of a loaded Unity scene in hierarchy order as 'path: components', plus '(inactive)' and '(+N)' for N children that are not listed: levels below maxDepth, and branches too large for one result. Pass such a path as `path` to list them. Transform is named only where it is the only component.",
  requires: ["unity_bridge"],
  inputShape: InputShape,
  run: (args, ctx) => listHierarchy(args, ctx),
};

export async function listHierarchy(args: HierarchyArgs, ctx: ToolContext): Promise<ToolEnvelope<HierarchyListing>> {
  const detailLevel = args.detailLevel ?? "normal";
  const maxDepth = args.maxDepth ?? (detailLevel === "summary" ? 1 : 32);
  const read = (depth: number, maxNodes: number) =>
    bridgeCall<SceneHierarchy>(
      ctx.bridge,
      BRIDGE_METHODS.sceneGetHierarchy,
      {
        scenePath: args.scenePath,
        maxDepth: depth,
        includeComponents: args.includeComponents ?? detailLevel !== "summary",
        maxNodes,
      },
      detailLevel
    );

  let tree = await read(args.path ? MAX_DEPTH : maxDepth, MAX_OBJECTS_READ);
  if (tree.ok && tree.data.truncated) {
    // Unity goes depth first, so the roots after the cut are missing entirely. Read all of the upper levels instead.
    tree = await read(args.path ? MAX_DEPTH : Math.min(maxDepth, 2), 0);
  }
  if (!tree.ok) return tree;
  const { scene, roots } = tree.data;
  const tops = args.path ? objectsAt(roots, args.path) : roots;
  if (args.path && tops.length === 0) {
    return err("OBJECT_NOT_FOUND", `No GameObject at '${args.path}' in ${scene || "the active scene"}.`, tree.meta);
  }

  const listed = selectObjects(tops, maxDepth, args.maxNodes, args.path !== undefined);
  const all = tops.flatMap(withDescendants);
  const isComplete = all.every((object) => object.childCount === (object.children?.length ?? 0));
  const unlistedRoots = tops.filter((object) => !listed.has(object)).length;
  return {
    ...tree,
    data: {
      scene,
      ...(isComplete ? { totalObjects: all.length } : {}),
      ...(isComplete && listed.size === all.length ? {} : { listed: listed.size }),
      ...(unlistedRoots > 0 ? { unlistedRoots } : {}),
      objects: all.filter((object) => listed.has(object)).map((object) => objectLine(object, listed)),
    },
  };
}

/** Level by level, and a branch with all of its children or none. Only the requested object's own children may be cut. */
function selectObjects(
  tops: SceneHierarchyNode[],
  maxDepth: number,
  maxObjects: number | undefined,
  isBranch: boolean
): Set<SceneHierarchyNode> {
  const listed = new Set<SceneHierarchyNode>();
  const limit = maxObjects ?? DEFAULT_LISTED_OBJECTS;
  let room = maxObjects ? Number.POSITIVE_INFINITY : DEFAULT_LIST_CHARS;
  const list = (objects: SceneHierarchyNode[]) => {
    for (const object of objects) {
      const size = lineSize(object);
      if (size > room || listed.size >= limit) return;
      room -= size;
      listed.add(object);
    }
  };

  list(tops);
  let level = tops;
  for (let depth = 0; depth < maxDepth && level.length > 0; depth++) {
    const next: SceneHierarchyNode[] = [];
    for (const object of level) {
      const children = object.children ?? [];
      const fits = listed.size + children.length <= limit && children.reduce((sum, child) => sum + lineSize(child), 0) <= room;
      if (!listed.has(object) || !(fits || (isBranch && depth === 0))) continue;
      list(children);
      next.push(...children);
    }
    level = next;
  }
  return listed;
}

function objectLine(object: SceneHierarchyNode, listed: ReadonlySet<SceneHierarchyNode>): string {
  const unlisted = object.childCount - (object.children ?? []).filter((child) => listed.has(child)).length;
  const components = object.components ?? [];
  const named = components.length > 1 ? components.filter((name) => name !== "Transform") : components;
  return [
    object.path,
    named.length > 0 ? `: ${named.join(", ")}` : "",
    object.active ? "" : " (inactive)",
    unlisted > 0 ? ` (+${unlisted})` : "",
  ].join("");
}

function lineSize(object: SceneHierarchyNode): number {
  return JSON.stringify(objectLine(object, NONE)).length + 1;
}
const NONE: ReadonlySet<SceneHierarchyNode> = new Set();

function objectsAt(objects: SceneHierarchyNode[], path: string): SceneHierarchyNode[] {
  return objects.flatMap((object) =>
    object.path === path ? [object] : path.startsWith(`${object.path}/`) ? objectsAt(object.children ?? [], path) : []);
}

function withDescendants(object: SceneHierarchyNode): SceneHierarchyNode[] {
  return [object, ...(object.children ?? []).flatMap(withDescendants)];
}
