import type {
  BrainQueryMatch,
  BrainQueryResult,
  KnowledgeEntity,
  KnowledgeFact,
  KnowledgeFactValue,
  KnowledgeManifest,
  KnowledgeProvenance,
} from "@uvibe/project-brain";

export const KNOWLEDGE_QUERY_MAX_BYTES = 16 * 1024;
export const KNOWLEDGE_RELATION_QUERY_MAX_BYTES = 32 * 1024;

const MAX_FACTS = 3;
const MAX_NEIGHBORS = 3;
const MAX_ARRAY_VALUES = 8;
const MAX_NAME_CHARS = 160;
const MAX_PATH_CHARS = 320;
const MAX_KEY_CHARS = 120;
const MAX_VALUE_CHARS = 320;
const MAX_ARRAY_VALUE_CHARS = 120;
const MAX_EVIDENCE_CHARS = 240;
const MAX_MANIFEST_ERRORS = 5;

const BEHAVIOR_FACT_TOKENS = new Set([
  "build", "change", "construct", "consume", "coordinate", "drop", "handle", "load", "open",
  "persist", "read", "respond", "retry", "save", "schedule", "select", "spawn", "unlock", "update", "write",
]);

/** Facts that a projected match shows as its kind, name, path or declaration, or through its other facts. */
const IMPLIED_FACTS = new Set([
  "path", "directory", "assetType", "language", "name", "symbol", "isUnityProject", "productName", "declaredTypeCount",
  "declarationKind", "qualifiedName", "namespace", "baseTypes", "memberSignatureCount",
]);

/**
 * What a model needs to know about each match and where to check it. An entity's own path and values are
 * not repeated as provenance, and counts appear only where something was left out.
 */
export function projectBrainQuery(result: BrainQueryResult) {
  const fromGraph = result.matchedBy === "relations";
  const maxBytes = fromGraph ? KNOWLEDGE_RELATION_QUERY_MAX_BYTES : KNOWLEDGE_QUERY_MAX_BYTES;
  const queryTokens = tokenize(result.query);
  const matches: ReturnType<typeof projectMatch>[] = [];
  let bytes = 0;
  for (const match of result.matches) {
    const projected = projectMatch(match, queryTokens, fromGraph);
    bytes += Buffer.byteLength(JSON.stringify(projected), "utf8") + 1;
    if (bytes > maxBytes) break;
    matches.push(projected);
  }
  return {
    matchedBy: result.matchedBy,
    matches,
    ...(fromGraph && result.total > matches.length ? { omitted: result.total - matches.length } : {}),
  };
}

export function projectKnowledgeManifest({ project, coverage }: KnowledgeManifest) {
  return {
    name: clipText(project.name, MAX_NAME_CHARS),
    ...projectCoverage(coverage),
    counts: coverage.counts,
  };
}

export function projectCoverage({ complete, scanned, discovered, errors }: KnowledgeManifest["coverage"]) {
  return {
    coverage: complete ? "complete" : `partial: ${scanned} of ${discovered} files, ${errors.length} errors`,
    ...(errors.length
      ? {
          errors: errors.slice(0, MAX_MANIFEST_ERRORS).map((error) => ({
            path: clipPath(error.path),
            message: clipText(error.message, MAX_VALUE_CHARS),
          })),
        }
      : {}),
  };
}

function projectMatch(match: BrainQueryMatch, queryTokens: string[], fromGraph: boolean) {
  const { entity } = match;
  const nameTokens = new Set(tokenize(entity.name));
  const factQueryTokens = queryTokens.filter((token) =>
    !nameTokens.has(token) || BEHAVIOR_FACT_TOKENS.has(token));
  const known = entity.facts.filter((fact) => !IMPLIED_FACTS.has(fact.key) && fact.value !== false);
  const facts = selectFacts(known, factQueryTokens.length ? factQueryTokens : queryTokens, fromGraph);
  const neighbors = match.neighbors
    .slice(0, MAX_NEIGHBORS)
    .map(({ relation, direction, entity: neighbor }) => ({
      relation: relation.kind,
      direction,
      ...projectSource(relation.provenance, [entity.path, neighbor.path, entity.name, neighbor.name]),
      entity: projectEntity(neighbor),
    }));
  return {
    ...(fromGraph ? {} : { score: match.score }),
    entity: { ...projectEntity(entity), ...projectDeclaration(entity) },
    ...(match.via
      ? { relation: match.via.kind, ...projectSource({ ...match.via.provenance, evidence: undefined }, [entity.path]) }
      : {}),
    ...(facts.length ? { facts: facts.map((fact) => projectFact(fact, entity.path)) } : {}),
    ...(facts.length && facts.length < known.length ? { factCount: known.length } : {}),
    ...(neighbors.length ? { neighbors } : {}),
    ...(neighbors.length < match.neighborCount ? { neighborCount: match.neighborCount } : {}),
  };
}

function projectEntity(entity: KnowledgeEntity) {
  return {
    kind: entity.kind,
    name: clipText(entity.name, MAX_NAME_CHARS),
    ...(entity.path ? { path: clipPath(entity.path) } : {}),
    ...(entity.scope === "external" ? { scope: entity.scope } : {}),
  };
}

function projectDeclaration(entity: KnowledgeEntity) {
  const find = (key: string) => entity.facts.find((fact) => fact.key === key);
  const declaration = find("declarationKind");
  if (!declaration) return {};
  const qualifiedName = String(find("qualifiedName")?.value ?? entity.name);
  const baseTypes = find("baseTypes")?.value;
  return {
    ...(declaration.provenance.line === undefined ? {} : { line: declaration.provenance.line }),
    ...(qualifiedName === entity.name ? {} : { qualifiedName: clipText(qualifiedName, MAX_VALUE_CHARS) }),
    ...(declaration.value === "class" ? {} : { declarationKind: declaration.value }),
    ...(baseTypes === undefined ? {} : { extends: projectFactValue(baseTypes).value }),
  };
}

/** The facts that match the query, then the first others unless the graph has already given the answer. */
function selectFacts(facts: KnowledgeFact[], queryTokens: string[], onlyRelevant: boolean): KnowledgeFact[] {
  return facts
    .map((fact, index) => ({ fact, index, relevance: factRelevance(fact, queryTokens) }))
    .filter(({ relevance }) => relevance > 0 || !onlyRelevant)
    .sort((left, right) => right.relevance - left.relevance || left.index - right.index)
    .slice(0, MAX_FACTS)
    .map(({ fact }) => fact);
}

function factRelevance(fact: KnowledgeFact, queryTokens: string[]): number {
  const text = `${fact.key} ${factValueText(fact.value)}`.toLowerCase();
  const factTokens = new Set(tokenize(text));
  const relevance = queryTokens.reduce(
    (score, token) => score + (factTokens.has(token)
      ? BEHAVIOR_FACT_TOKENS.has(token) ? 4 : 2
      : text.includes(token) ? 1 : 0),
    0
  );
  return relevance > 0 && fact.key === "memberSignature" && String(fact.value).includes("(")
    ? relevance + 5
    : relevance;
}

function projectFact(fact: KnowledgeFact, entityPath: string | undefined) {
  return {
    key: clipText(fact.key, MAX_KEY_CHARS),
    ...projectFactValue(fact.value),
    ...projectSource(fact.provenance, [entityPath, fact.value]),
  };
}

function projectFactValue(value: KnowledgeFactValue): { value: KnowledgeFactValue; valueCount?: number } {
  if (Array.isArray(value)) {
    return {
      value: value.slice(0, MAX_ARRAY_VALUES).map((entry) => clipText(entry, MAX_ARRAY_VALUE_CHARS)),
      ...(value.length > MAX_ARRAY_VALUES ? { valueCount: value.length } : {}),
    };
  }
  return { value: typeof value === "string" ? clipText(value, MAX_VALUE_CHARS) : value };
}

/** The line, with the file and the source text unless they are already `shown` next to it. */
function projectSource({ path, line, evidence }: KnowledgeProvenance, shown: Array<KnowledgeFactValue | undefined>) {
  return {
    ...(shown.includes(path) ? {} : { path: clipPath(path) }),
    ...(line === undefined ? {} : { line }),
    ...(evidence && !shown.includes(evidence.replace(/[\s;{]+$/, ""))
      ? { evidence: clipText(evidence, MAX_EVIDENCE_CHARS) }
      : {}),
  };
}

function tokenize(value: string): string[] {
  return Array.from(
    new Set(
      value
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map((token) => normalizeQueryToken(token.toLowerCase()))
        .filter((token) => !PROJECTION_STOPWORDS.has(token))
    )
  );
}

const PROJECTION_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for", "from", "how",
  "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "what", "where", "which",
  "who", "why", "with", "find", "handle", "locate", "show", "tell", "use",
]);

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
  if (
    token.length > 4 && token.endsWith("s") &&
    !token.endsWith("ss") && !token.endsWith("us") && !token.endsWith("is")
  ) return token.slice(0, -1);
  return token;
}

function factValueText(value: KnowledgeFactValue): string {
  return Array.isArray(value) ? value.join(" ") : String(value);
}

function clipText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
}

function clipPath(value: string): string {
  return clipMiddle(value, MAX_PATH_CHARS);
}

function clipMiddle(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const left = Math.ceil((maxChars - 1) / 2);
  const right = Math.floor((maxChars - 1) / 2);
  return `${value.slice(0, left)}…${value.slice(value.length - right)}`;
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
