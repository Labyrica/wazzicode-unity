import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { acquireFilesystemLock } from "@uvibe/safety";

export const KNOWLEDGE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_KNOWLEDGE_SCAN_CAP = 25_000;

export type KnowledgeEntityKind =
  | "project"
  | "package"
  | "scene"
  | "prefab"
  | "script"
  | "type"
  | "module";

export type KnowledgeRelationKind = "contains" | "declares" | "derives" | "references";
export type KnowledgeScope = "project" | "first-party" | "package" | "external";
export type KnowledgeSourceKind =
  | "filesystem"
  | "project-settings"
  | "package-manifest"
  | "csharp-text"
  | "derived";
export type KnowledgeFactValue = string | number | boolean | string[];

export interface KnowledgeProvenance {
  source: KnowledgeSourceKind;
  path: string;
  line?: number;
  evidence?: string;
  heuristic?: boolean;
}

export interface KnowledgeFact {
  key: string;
  value: KnowledgeFactValue;
  provenance: KnowledgeProvenance;
  observedAt: number;
  confidence?: number;
}

export interface KnowledgeEntity {
  id: string;
  kind: KnowledgeEntityKind;
  name: string;
  path?: string;
  scope: KnowledgeScope;
  facts: KnowledgeFact[];
}

export interface KnowledgeRelation {
  id: string;
  kind: KnowledgeRelationKind;
  from: string;
  to: string;
  provenance: KnowledgeProvenance;
  observedAt: number;
  confidence?: number;
}

export interface KnowledgeScanError {
  path: string;
  message: string;
}

export interface KnowledgeScopeCoverage {
  root: "Assets" | "Packages";
  discovered: number;
  scanned: number;
  scripts: number;
}

export interface KnowledgeManifest {
  schemaVersion: typeof KNOWLEDGE_SCHEMA_VERSION;
  generatedAt: number;
  project: {
    id: string;
    path: ".";
    name: string;
    isUnityProject: boolean;
  };
  coverage: {
    cap: number;
    discovered: number;
    scanned: number;
    complete: boolean;
    truncated: boolean;
    errors: KnowledgeScanError[];
    counts: {
      files: number;
      firstPartyScripts: number;
      packageScripts: number;
      scenes: number;
      prefabs: number;
      entities: number;
      relations: number;
    };
    scopes: {
      firstParty: KnowledgeScopeCoverage;
      packages: KnowledgeScopeCoverage;
    };
  };
  fingerprint: {
    algorithm: "sha256";
    source: string;
    content: string;
  };
  dirty: {
    value: boolean;
    reasons: KnowledgeDirtyReason[];
  };
}

export interface KnowledgeDirtyReason {
  at: number;
  change: string;
}

export interface KnowledgeBase {
  manifest: KnowledgeManifest;
  entities: KnowledgeEntity[];
  relations: KnowledgeRelation[];
}

export interface BrainQueryOptions {
  query: string;
  kinds?: KnowledgeEntityKind[];
  limit?: number;
}

export interface BrainQueryNeighbor {
  relation: KnowledgeRelation;
  direction: "incoming" | "outgoing";
  entity: KnowledgeEntity;
}

export interface BrainQueryMatch {
  entity: KnowledgeEntity;
  score: number;
  /** The relation that makes it part of an answer from the graph. */
  via?: KnowledgeRelation;
  /** For a text match, the most relevant of its relations; a script has those of the types it declares. */
  neighbors: BrainQueryNeighbor[];
  neighborCount: number;
}

export interface BrainQueryResult {
  query: string;
  generatedAt: number;
  /** "relations": the graph answered, and nothing else matches. "text": the closest names and declarations. */
  matchedBy: "relations" | "text";
  /** How many entities match without the limit. */
  total: number;
  matches: BrainQueryMatch[];
}

type RankedKnowledgeEntity = Pick<BrainQueryMatch, "entity" | "score" | "via">;

interface QueryScoringContext {
  tokens: string[];
  rawQuery: string;
  naturalQuestion: boolean;
  packageIntent: boolean;
  editorIntent: boolean;
  runtimeIntent: boolean;
  testIntent: boolean;
  consumerIntent: boolean;
  kindIntents: Set<KnowledgeEntityKind>;
}

const projectOperationQueues = new Map<string, Promise<void>>();
export const KNOWLEDGE_LOCK_TIMEOUT_MS = 11 * 60_000;
export const MAX_QUERY_LIMIT = 50;

export interface KnowledgeLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  pollMs?: number;
}

export function knowledgeDirectory(projectPath: string): string {
  return path.join(projectPath, ".unity-vibe", "knowledge");
}

export async function readKnowledgeBase(projectPath: string): Promise<KnowledgeBase | null> {
  const dir = knowledgeDirectory(projectPath);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await readKnowledgeBaseOnce(dir);
    if (result) return result;
  }
  return null;
}

export interface KnowledgeOverview {
  manifest: KnowledgeManifest;
  /** Names of the first few first-party modules. */
  modules: string[];
}

const OVERVIEW_BYTES = 64 * 1024;

/**
 * The map's key facts as they were last written, without loading the map, which takes seconds on a
 * large project. Entities are stored sorted by kind and id, so first-party modules lead the file.
 */
export async function readKnowledgeOverview(projectPath: string, moduleLimit: number): Promise<KnowledgeOverview | null> {
  const dir = knowledgeDirectory(projectPath);
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(dir, "manifest.json"), "utf8")) as KnowledgeManifest;
    if (manifest.schemaVersion !== KNOWLEDGE_SCHEMA_VERSION) return null;
    const file = await fs.open(path.join(dir, "entities.jsonl"), "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(OVERVIEW_BYTES), 0, OVERVIEW_BYTES, 0);
      const head = buffer.toString("utf8", 0, bytesRead);
      const modules = parseJsonLines<KnowledgeEntity>(head.slice(0, head.lastIndexOf("\n") + 1))
        .filter((entity) => entity.kind === "module" && entity.scope === "first-party")
        .slice(0, moduleLimit)
        .map((entity) => entity.name);
      return { manifest, modules };
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

export async function queryBrain(projectPath: string, opts: BrainQueryOptions): Promise<BrainQueryResult> {
  const brain = await readKnowledgeBase(projectPath);
  return brain
    ? queryKnowledgeBase(brain, opts)
    : { query: opts.query, generatedAt: 0, matchedBy: "text", total: 0, matches: [] };
}

/** `queryBrain` for a caller that has already loaded the map. */
export function queryKnowledgeBase(brain: KnowledgeBase, opts: BrainQueryOptions): BrainQueryResult {
  const allowedKinds = opts.kinds ? new Set(opts.kinds) : null;
  const entityById = new Map(brain.entities.map((entity) => [entity.id, entity]));
  const answer = { query: opts.query, generatedAt: brain.manifest.generatedAt };
  const related = relationQueryMatches(brain, opts.query, allowedKinds, entityById);
  if (related) {
    return {
      ...answer,
      matchedBy: "relations",
      total: related.length,
      matches: related.slice(0, clampLimit(opts.limit, MAX_QUERY_LIMIT))
        .map((match) => ({ ...match, neighbors: [], neighborCount: 0 })),
    };
  }

  const scoring = queryScoringContext(opts.query, allowedKinds);
  const ranked = withoutWeakMatches(suppressDuplicateScripts(rankEntities(brain, allowedKinds, scoring), scoring));
  const shown = ranked.slice(0, clampLimit(opts.limit, 4));

  // Relations connect types; to a reader those of a type are also those of its script.
  const ownerIds = new Map(shown.map(({ entity }) => [entity.id, [entity.id]]));
  for (const { kind, from, to } of brain.relations) {
    if (kind === "declares" && ownerIds.has(from)) addToMapList(ownerIds, to, from);
  }
  const neighborsByOwner = new Map<string, BrainQueryNeighbor[]>();
  const collect = (
    relation: KnowledgeRelation,
    direction: BrainQueryNeighbor["direction"],
    nearId: string,
    farId: string,
  ): void => {
    const neighbor = entityById.get(farId);
    if (!neighbor) return;
    for (const ownerId of ownerIds.get(nearId) ?? []) {
      // A type has its base types among its facts.
      if (relation.kind === "derives" && direction === "outgoing" && ownerId === nearId) continue;
      // What happens within one file shows when it is read.
      if (neighbor.path === entityById.get(ownerId)?.path) continue;
      addToMapList(neighborsByOwner, ownerId, { relation, direction, entity: neighbor });
    }
  };
  for (const relation of brain.relations) {
    if (relation.kind === "declares") continue;
    collect(relation, "outgoing", relation.from, relation.to);
    // The folder or type an entity is in shows in its path and qualified name.
    if (relation.kind !== "contains") collect(relation, "incoming", relation.to, relation.from);
  }

  return {
    ...answer,
    matchedBy: "text",
    total: ranked.length,
    matches: shown.map((match) => {
      const neighbors = neighborsByOwner.get(match.entity.id) ?? [];
      return {
        ...match,
        neighbors: neighbors
          .map((neighbor) => ({ neighbor, relevance: neighborRelevance(neighbor.entity, neighbor.relation, scoring) }))
          .sort((left, right) => right.relevance - left.relevance
            || left.neighbor.relation.id.localeCompare(right.neighbor.relation.id))
          .slice(0, 20)
          .map(({ neighbor }) => neighbor),
        neighborCount: neighbors.length,
      };
    }),
  };
}

function rankEntities(
  brain: KnowledgeBase,
  allowedKinds: Set<KnowledgeEntityKind> | null,
  scoring: QueryScoringContext,
): RankedKnowledgeEntity[] {
  const ownership = graphOwnershipScores(brain, scoring);
  return brain.entities
    .filter((entity) => !allowedKinds || allowedKinds.has(entity.kind))
    .map((entity) => ({
      entity,
      score: lexicalScore(entity, scoring) + (ownership.get(entity.id) ?? 0),
    }))
    .filter((entry) => entry.score > 0)
    .sort(compareRankedEntities);
}

/** Next to a good answer, entities that share a word with the question by chance only cost the reader time. */
function withoutWeakMatches(ranked: RankedKnowledgeEntity[]): RankedKnowledgeEntity[] {
  return ranked.filter(({ score }) => score * 4 >= ranked[0].score);
}

/** A type carries everything the map knows about the script it is named after. */
function suppressDuplicateScripts(
  ranked: RankedKnowledgeEntity[],
  context: QueryScoringContext,
): RankedKnowledgeEntity[] {
  if (context.kindIntents.has("script")) return ranked;
  const typeKeys = new Set(ranked
    .filter(({ entity }) => entity.kind === "type" && entity.path)
    .map(({ entity }) => `${entity.path}\0${entity.name}`));
  return ranked.filter(({ entity }) => entity.kind !== "script"
    || !entity.path
    || !typeKeys.has(`${entity.path}\0${entity.name}`));
}

export async function markBrainDirty(projectPath: string, change: string): Promise<KnowledgeManifest | null> {
  return withKnowledgeProjectLock(projectPath, () => markBrainDirtyUnlocked(projectPath, change));
}

export async function withKnowledgeProjectLock<T>(
  projectPath: string,
  operation: () => Promise<T>,
  opts: KnowledgeLockOptions = {},
): Promise<T> {
  const key = path.resolve(projectPath);
  const previous = projectOperationQueues.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => current);
  projectOperationQueues.set(key, queued);
  await previous.catch(() => undefined);
  let releaseFilesystem: (() => Promise<void>) | undefined;
  try {
    releaseFilesystem = await acquireFilesystemLock(key, "knowledge.lock", {
      timeoutMs: KNOWLEDGE_LOCK_TIMEOUT_MS,
      ...opts,
      operation: "project map",
    });
    return await operation();
  } finally {
    try {
      await releaseFilesystem?.();
    } finally {
      release();
      if (projectOperationQueues.get(key) === queued) projectOperationQueues.delete(key);
    }
  }
}

async function markBrainDirtyUnlocked(projectPath: string, change: string): Promise<KnowledgeManifest | null> {
  const dir = knowledgeDirectory(projectPath);
  const manifestPath = path.join(dir, "manifest.json");
  let manifest: KnowledgeManifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as KnowledgeManifest;
  } catch {
    return null;
  }
  const normalized = change.trim() || "unspecified project change";
  manifest.dirty = {
    value: true,
    reasons: [...manifest.dirty.reasons, { at: Date.now(), change: normalized }].slice(-100),
  };
  await writeKnowledgeManifest(projectPath, manifest);
  return manifest;
}

export async function writeKnowledgeManifest(projectPath: string, manifest: KnowledgeManifest): Promise<void> {
  await atomicWriteFile(
    path.join(knowledgeDirectory(projectPath), "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
}

export async function writeKnowledgeBase(
  projectPath: string,
  brain: KnowledgeBase,
  indexMarkdown: string,
  serialized: SerializedKnowledge = serializeKnowledge(brain.entities, brain.relations),
): Promise<string[]> {
  const dir = knowledgeDirectory(projectPath);
  await fs.mkdir(dir, { recursive: true });
  const entitiesPath = path.join(dir, "entities.jsonl");
  const relationsPath = path.join(dir, "relations.jsonl");
  const indexPath = path.join(dir, "index.md");
  const manifestPath = path.join(dir, "manifest.json");

  await Promise.all([
    atomicWriteFile(entitiesPath, serialized.entities),
    atomicWriteFile(relationsPath, serialized.relations),
    atomicWriteFile(indexPath, indexMarkdown),
  ]);
  await writeKnowledgeManifest(projectPath, brain.manifest);
  return [manifestPath, entitiesPath, relationsPath, indexPath];
}

/** The map as its files hold it, which is also what the content fingerprint covers. */
export interface SerializedKnowledge {
  entities: string;
  relations: string;
}

export function serializeKnowledge(entities: KnowledgeEntity[], relations: KnowledgeRelation[]): SerializedKnowledge {
  return { entities: toJsonLines(entities), relations: toJsonLines(relations) };
}

export function serializedFingerprint({ entities, relations }: SerializedKnowledge): string {
  return createHash("sha256").update(entities).update("\u0000").update(relations).digest("hex");
}

export function knowledgeContentFingerprint(entities: KnowledgeEntity[], relations: KnowledgeRelation[]): string {
  return serializedFingerprint(serializeKnowledge(entities, relations));
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function atomicWriteFile(file: string, contents: string): Promise<void> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomSuffix()}.tmp`);
  try {
    await fs.writeFile(temp, contents, "utf8");
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function parseJsonLines<T>(raw: string): T[] {
  if (!raw.trim()) return [];
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as T);
}

async function readKnowledgeBaseOnce(dir: string): Promise<KnowledgeBase | null> {
  const manifestPath = path.join(dir, "manifest.json");
  try {
    const manifestBefore = await fs.readFile(manifestPath, "utf8");
    const [entitiesRaw, relationsRaw] = await Promise.all([
      readJsonLines(path.join(dir, "entities.jsonl")),
      readJsonLines(path.join(dir, "relations.jsonl")),
    ]);
    const manifestAfter = await fs.readFile(manifestPath, "utf8");
    if (manifestBefore !== manifestAfter) return null;
    const manifest = JSON.parse(manifestAfter) as KnowledgeManifest;
    if (manifest.schemaVersion !== KNOWLEDGE_SCHEMA_VERSION) return null;
    if (manifest.fingerprint.content !== serializedFingerprint({ entities: entitiesRaw, relations: relationsRaw })) {
      return null;
    }
    const entities = parseJsonLines<KnowledgeEntity>(entitiesRaw);
    const relations = parseJsonLines<KnowledgeRelation>(relationsRaw);
    if (manifest.coverage.counts.entities !== entities.length) return null;
    if (manifest.coverage.counts.relations !== relations.length) return null;
    const entityIds = new Set(entities.map((entity) => entity.id));
    if (entityIds.size !== entities.length) return null;
    const relationIds = new Set(relations.map((relation) => relation.id));
    if (relationIds.size !== relations.length) return null;
    if (relations.some((relation) => !entityIds.has(relation.from) || !entityIds.has(relation.to))) return null;
    return { manifest, entities, relations };
  } catch {
    return null;
  }
}

/** Git may have checked the map out with Windows line endings; the fingerprint covers plain ones. */
async function readJsonLines(file: string): Promise<string> {
  const raw = await fs.readFile(file, "utf8");
  return raw.includes("\r\n") ? raw.replaceAll("\r\n", "\n") : raw;
}

function toJsonLines<T>(values: T[]): string {
  return values.length ? `${values.map((value) => JSON.stringify(value)).join("\n")}\n` : "";
}

const GRAMMAR_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for", "from", "how", "i",
  "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "what", "where", "which", "who",
  "why", "with",
]);

const QUERY_INTENT_STOPWORDS = new Set([
  "find", "handle", "handling", "locate", "responsibility", "responsible", "show", "tell", "use", "used",
]);

const BEHAVIOR_TOKENS = new Set([
  "build", "change", "construct", "consume", "coordinate", "drop", "handle", "load", "open",
  "persist", "read", "respond", "retry", "save", "schedule", "select", "spawn", "unlock", "update", "write",
]);

const OWNER_NAME_TOKENS = new Set([
  "controller", "director", "flow", "hub", "manager", "service", "system", "ui",
]);

function tokenizeQuery(value: string): string[] {
  const tokens = tokenizeText(value).filter((token) => !GRAMMAR_STOPWORDS.has(token));
  const semantic = tokens.filter((token) => !QUERY_INTENT_STOPWORDS.has(token));
  return semantic.length ? semantic : tokens;
}

function tokenizeText(value: string): string[] {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((token) => normalizeQueryToken(token.toLowerCase()));
  return Array.from(new Set(words));
}

function normalizeQueryToken(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) {
    let base = token.slice(0, -3);
    if (base.length > 2 && base.at(-1) === base.at(-2)) base = base.slice(0, -1);
    if (base.endsWith("v")) base += "e";
    return base;
  }
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 6 && token.endsWith("tion")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ed")) {
    let base = token.slice(0, -2);
    if (base.length > 2 && base.at(-1) === base.at(-2)) base = base.slice(0, -1);
    if (/(?:at|iz|ul)$/.test(base) || /[gsv]$/.test(base)) base += "e";
    return base;
  }
  if (token.length > 5 && token.endsWith("sses")) return token.slice(0, -2);
  if (
    token.length > 4 && token.endsWith("s") &&
    !token.endsWith("ss") && !token.endsWith("us") && !token.endsWith("is")
  ) return token.slice(0, -1);
  return token;
}

function queryScoringContext(
  rawQuery: string,
  allowedKinds: Set<KnowledgeEntityKind> | null,
): QueryScoringContext {
  const tokens = tokenizeQuery(rawQuery);
  const kindIntents = new Set<KnowledgeEntityKind>();
  for (const token of tokens) {
    if (token === "class" || token === "struct" || token === "interface" || token === "enum") {
      kindIntents.add("type");
    } else if (isKnowledgeEntityKind(token)) {
      kindIntents.add(token);
    }
  }
  const packageIntent = kindIntents.has("package") || /(?:^|[^a-z0-9])com\.[a-z0-9]/i.test(rawQuery)
    || (allowedKinds?.has("package") ?? false);
  return {
    tokens,
    rawQuery,
    naturalQuestion: /\b(?:how|what|where|which|who|why)\b/i.test(rawQuery)
      || [...QUERY_INTENT_STOPWORDS].some((word) => new RegExp(`\\b${word}\\w*\\b`, "i").test(rawQuery)),
    packageIntent,
    editorIntent: /\b(?:editor|inspector|authoring)\b/i.test(rawQuery),
    runtimeIntent: /\b(?:runtime|gameplay|in-game|production)\b/i.test(rawQuery),
    testIntent: /\b(?:test|tests|testing|fixture|fixtures)\b/i.test(rawQuery),
    consumerIntent: /\b(?:consume|consumer|handle|process|read|use|uses|using|reference|references)\w*\b/i.test(rawQuery),
    kindIntents,
  };
}

function lexicalScore(entity: KnowledgeEntity, context: QueryScoringContext): number {
  if (context.tokens.length === 0) return 0;
  const nameTokens = new Set(tokenizeText(entity.name));
  const pathTokens = new Set(tokenizeText(entity.path ?? ""));
  const factTokens = new Set<string>();
  let bestFactOverlap = 0;
  for (const fact of entity.facts) {
    const tokens = tokenizeText(`${fact.key} ${factValueText(fact.value)}`);
    let overlap = 0;
    for (const token of tokens) {
      if (!context.tokens.includes(token)) continue;
      factTokens.add(token);
      overlap += BEHAVIOR_TOKENS.has(token) ? 2 : 1;
    }
    bestFactOverlap = Math.max(bestFactOverlap, overlap);
  }
  const exact = context.rawQuery.trim().toLowerCase();
  let score = exact && entity.name.toLowerCase() === exact ? 120 : 0;
  for (const token of context.tokens) {
    if (nameTokens.has(token)) score += BEHAVIOR_TOKENS.has(token) ? 40 : 24;
    if (pathTokens.has(token)) score += 8;
    if (factTokens.has(token)) score += 3;
  }
  const matchedNameTokens = [...nameTokens].filter((token) => context.tokens.includes(token));
  if (nameTokens.size > 0 && matchedNameTokens.length === nameTokens.size) score += 18;
  score += bestFactOverlap * 5;
  if (context.kindIntents.has(entity.kind)) score += 16;
  if (score === 0) return 0;
  if (context.packageIntent) {
    if (entity.scope === "package") score += 24;
  } else if (entity.scope === "first-party") {
    score += 18;
  } else if (entity.scope === "external") {
    score -= 6;
  }
  if (context.naturalQuestion && context.kindIntents.size === 0) {
    if (entity.kind === "type") score += 24;
    else if (entity.kind === "script") score += 10;
    else if (entity.kind === "scene" || entity.kind === "prefab") score -= 16;
    if (
      entity.kind === "type" || entity.kind === "script"
    ) {
      if ([...nameTokens].some((token) => OWNER_NAME_TOKENS.has(token))) {
        score += 10;
        const subjectTokens = [...nameTokens].filter((token) => !OWNER_NAME_TOKENS.has(token));
        if (subjectTokens.length > 0 && subjectTokens.every((token) => context.tokens.includes(token))) {
          score += 25;
        }
      }
    }
  }
  const testLike = nameTokens.has("test") || pathTokens.has("test") || pathTokens.has("tests");
  const editorLike = nameTokens.has("editor") || pathTokens.has("editor");
  if (testLike && !context.testIntent) score -= context.runtimeIntent ? 200 : 70;
  if (editorLike && !context.editorIntent) score -= context.runtimeIntent ? 200 : 60;
  return score;
}

/** For a question about who uses something: favours the types that reference what the query names. */
function graphOwnershipScores(brain: KnowledgeBase, context: QueryScoringContext): Map<string, number> {
  const scores = new Map<string, number>();
  if (!context.consumerIntent) return scores;
  const named = new Set<string>();
  const types = new Set<string>();
  for (const entity of brain.entities) {
    if (entity.kind === "type") types.add(entity.id);
    if (!explicitlyNamedByQuery(entity, context)) continue;
    named.add(entity.id);
    if (entity.kind === "type") scores.set(entity.id, -60);
  }
  for (const relation of brain.relations) {
    if (relation.kind !== "references" || !named.has(relation.to) || !types.has(relation.from)) continue;
    scores.set(relation.from, Math.min(140, (scores.get(relation.from) ?? 0) + 60));
  }
  return scores;
}

function explicitlyNamedByQuery(entity: KnowledgeEntity, context: QueryScoringContext): boolean {
  const tokens = tokenizeText(entity.name)
    .filter((token) => token.length > 1 && !OWNER_NAME_TOKENS.has(token));
  return tokens.length >= 2 && tokens.every((token) => context.tokens.includes(token));
}

function neighborRelevance(
  entity: KnowledgeEntity,
  relation: KnowledgeRelation,
  context: QueryScoringContext,
): number {
  let score = Math.max(0, lexicalScore(entity, context));
  const relationTokens = new Set(tokenizeText([
    relation.kind,
    relation.provenance.path,
    relation.provenance.evidence ?? "",
  ].join(" ")));
  for (const token of context.tokens) if (relationTokens.has(token)) score += 4;
  return score;
}

function relationQueryMatches(
  brain: KnowledgeBase,
  rawQuery: string,
  allowedKinds: Set<KnowledgeEntityKind> | null,
  entityById: Map<string, KnowledgeEntity>,
): RankedKnowledgeEntity[] | null {
  const matches: RankedKnowledgeEntity[] = [];
  const match = (id: string, via?: KnowledgeRelation, score = 200): void => {
    const entity = entityById.get(id);
    if (entity && (!allowedKinds || allowedKinds.has(entity.kind))) matches.push({ entity, score, via });
  };
  const typesNamed = (name: string) =>
    brain.entities.filter((entity) => entity.kind === "type" && entityMatchesName(entity, name));

  const derivedTarget = derivedTargetFromQuery(rawQuery);
  if (derivedTarget) {
    const reached = new Set(typesNamed(derivedTarget).map((entity) => entity.id));
    if (reached.size === 0) return null;
    const derivesByBase = new Map<string, KnowledgeRelation[]>();
    for (const relation of brain.relations) {
      if (relation.kind === "derives") addToMapList(derivesByBase, relation.to, relation);
    }
    // Direct subtypes first, then theirs.
    for (let level = [...reached], score = 200; level.length; score--) {
      const next: string[] = [];
      for (const relation of level.flatMap((base) => derivesByBase.get(base) ?? [])) {
        if (reached.has(relation.from)) continue;
        reached.add(relation.from);
        next.push(relation.from);
        match(relation.from, relation, score);
      }
      level = next;
    }
    return uniqueRanked(matches);
  }

  const moduleName = moduleContentsTargetFromQuery(rawQuery);
  if (moduleName) {
    const visited = new Set(brain.entities
      .filter((entity) => entity.kind === "module" && entityMatchesName(entity, moduleName))
      .map((entity) => entity.id));
    if (visited.size === 0) return null;
    const contentsByOwner = new Map<string, string[]>();
    for (const relation of brain.relations) {
      if (relation.kind === "contains") addToMapList(contentsByOwner, relation.from, relation.to);
    }
    for (const owner of visited) {
      for (const id of contentsByOwner.get(owner) ?? []) {
        const kind = entityById.get(id)?.kind;
        if (kind === "module") visited.add(id);
        else if (kind === "script") match(id);
      }
    }
    return uniqueRanked(matches);
  }

  const dependency = dependencyTargetFromQuery(rawQuery);
  if (!dependency) return null;
  const subjects = typesNamed(dependency.target);
  if (subjects.length === 0) return null;
  if (dependency.incoming && subjects.some((subject) => nameIsShared(brain, subject.name))) return null;
  const subjectIds = new Set(subjects.map((entity) => entity.id));
  for (const relation of brain.relations) {
    if (relation.kind !== "references" && relation.kind !== "derives") continue;
    const [subject, other] = dependency.incoming ? [relation.to, relation.from] : [relation.from, relation.to];
    if (subjectIds.has(subject) && !subjectIds.has(other)) match(other, relation);
  }
  return uniqueRanked(matches);
}

/** Whether different types have this name. Nothing links to them then, as the text does not tell which is meant. */
function nameIsShared(brain: KnowledgeBase, name: string): boolean {
  const types = brain.entities.filter((entity) =>
    entity.kind === "type" && entity.scope !== "external" && entity.name === name);
  const factOf = (entity: KnowledgeEntity, key: string) => entity.facts.find((fact) => fact.key === key)?.value;
  return types.length > 1 && !types.every((type) =>
    factOf(type, "partial") === true && factOf(type, "qualifiedName") === factOf(types[0], "qualifiedName"));
}

const NAME_PATTERN = String.raw`([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)`;
const DERIVED_QUERIES = [
  new RegExp(String.raw`\b(?:class(?:es)?|types?|scripts?|what|who)\s+(?:(?:that|which)\s+)?(?:deriv(?:e|es|ed|ing)|inherit(?:s|ed|ing)?|extend(?:s|ed|ing)?|implement(?:s|ed|ing)?)\s+(?:from\s+)?(?:the\s+)?${NAME_PATTERN}`, "i"),
  new RegExp(String.raw`\b(?:subclasses|implementations|derivatives)\s+of\s+(?:the\s+)?${NAME_PATTERN}`, "i"),
];
const DEPENDENCY_QUERY = new RegExp(String.raw`^\s*${NAME_PATTERN}\s+(dependencies|dependents|references)\s*[?!.]*\s*$`, "i");
const USER_QUERIES = [
  new RegExp(String.raw`^\s*(?:who|what|which\s+\w+)\s+(?:uses?|references?|depends?\s+on)\s+(?:the\s+)?${NAME_PATTERN}(?:\s+(?:class|type|script))?\s*[?!.]*\s*$`, "i"),
  new RegExp(String.raw`^\s*where\s+is\s+(?:the\s+)?${NAME_PATTERN}(?:\s+(?:class|type|script))?\s+(?:used|referenced)\s*[?!.]*\s*$`, "i"),
];

function firstCapture(patterns: RegExp[], query: string): string | null {
  for (const pattern of patterns) {
    const match = pattern.exec(query);
    if (match) return match[1];
  }
  return null;
}

function derivedTargetFromQuery(query: string): string | null {
  return firstCapture(DERIVED_QUERIES, query);
}

function moduleContentsTargetFromQuery(query: string): string | null {
  const match = /\bscripts?\s+(?:contained\s+)?in\s+(?:the\s+)?(.+?)\s+(?:modules?|folders?|director(?:y|ies))\b/i.exec(query);
  return match?.[1].trim() || null;
}

function dependencyTargetFromQuery(query: string): { target: string; incoming: boolean } | null {
  const named = DEPENDENCY_QUERY.exec(query);
  if (named) return { target: named[1], incoming: named[2].toLowerCase() === "dependents" };
  const used = firstCapture(USER_QUERIES, query);
  return used ? { target: used, incoming: true } : null;
}

function entityMatchesName(entity: KnowledgeEntity, expected: string): boolean {
  const normalized = expected.toLowerCase();
  if (entity.name.toLowerCase() === normalized) return true;
  return entity.facts.some((fact) =>
    fact.key === "qualifiedName" && String(fact.value).toLowerCase() === normalized);
}

function uniqueRanked(values: RankedKnowledgeEntity[]): RankedKnowledgeEntity[] {
  const unique = new Map<string, RankedKnowledgeEntity>();
  for (const value of values) if (!unique.has(value.entity.id)) unique.set(value.entity.id, value);
  return [...unique.values()].sort(compareRankedEntities);
}

function compareRankedEntities(a: RankedKnowledgeEntity, b: RankedKnowledgeEntity): number {
  return b.score - a.score
    || scopePriority(a.entity.scope) - scopePriority(b.entity.scope)
    || a.entity.id.localeCompare(b.entity.id);
}

function scopePriority(scope: KnowledgeScope): number {
  switch (scope) {
    case "first-party": return 0;
    case "project": return 1;
    case "package": return 2;
    case "external": return 3;
  }
}

function isKnowledgeEntityKind(value: string): value is KnowledgeEntityKind {
  return value === "project" || value === "package" || value === "scene" || value === "prefab"
    || value === "script" || value === "type" || value === "module";
}

function factValueText(value: KnowledgeFactValue): string {
  return Array.isArray(value) ? value.join(" ") : String(value);
}

function clampLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(MAX_QUERY_LIMIT, Math.max(1, Math.floor(limit)));
}

function addToMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2);
}
