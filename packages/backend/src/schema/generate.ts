/**
 * Schema generation pipeline.
 *
 * 1. Hash model source files
 * 2. If hash matches .parcae/schema.json cache → load from cache
 * 3. Otherwise, run ts-morph to read actual TypeScript types
 * 4. Write results to .parcae/schema.json
 *
 * No transformers, no build plugins, no binaries, no fallbacks.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ModelConstructor, SchemaDefinition } from "@parcae/model";
import { log } from "../logger";
import { SchemaResolver } from "./resolver";

/**
 * Part of each cache key. Raise it when a TypeScript type maps to another column type: the model
 * sources a cache is keyed on do not change then, so an old cache would hide the new mapping.
 */
const RESOLVER_VERSION = 14;

// ─── Types ───────────────────────────────────────────────────────────────────

interface GenerateOptions {
  projectRoot: string;
  modelsPath?: string;
  /** Resolve again even when the cache is current. */
  force?: boolean;
}

interface GenerateResult {
  schemas: Map<string, SchemaDefinition>;
  cached: boolean;
}

// ─── File hashing ────────────────────────────────────────────────────────────

function collectTsFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => /(?<!\.d)\.ts$/.test(path) && !path.includes("node_modules"))
    .map((path) => join(dir, path))
    .sort();
}

/** The cache key of the schemas these files resolve to. */
function cacheKey(files: string[]): string {
  const hash = createHash("sha256");
  for (const file of files) hash.update(readFileSync(file));
  return `v${RESOLVER_VERSION}:${hash.digest("hex").slice(0, 16)}`;
}

// ─── .parcae/ management ─────────────────────────────────────────────────────

function ensureParcaeDir(projectRoot: string): string {
  const parcaeDir = join(projectRoot, ".parcae");
  if (!existsSync(parcaeDir)) mkdirSync(parcaeDir, { recursive: true });
  const gitignorePath = join(parcaeDir, ".gitignore");
  if (!existsSync(gitignorePath)) writeFileSync(gitignorePath, "*\n");
  return parcaeDir;
}

// ─── Find models directory ───────────────────────────────────────────────────

function findModelsDir(
  projectRoot: string,
  modelsPath?: string,
): string | null {
  const candidates = modelsPath
    ? [modelsPath]
    : ["packages/models/src", "../../packages/models/src", "../models/src", "packages/models", "../../packages/models", "models"];
  return candidates.map((path) => resolve(projectRoot, path)).find((path) => existsSync(path)) ?? null;
}

// ─── Cache ───────────────────────────────────────────────────────────────────

interface CachedSchemas {
  hash: string;
  schemas: Record<string, SchemaDefinition>;
}

/** The cache file, or null when there is none or a stopped process left half of one. */
function readCache(projectRoot: string): CachedSchemas | null {
  const path = join(projectRoot, ".parcae", "schema.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    log.warn(`${path} is not valid JSON. The schemas will be resolved again.`);
    return null;
  }
}

/** The cached schemas that match the resolver and, where the model sources are present, the sources. */
export function loadCachedSchemas(projectRoot: string): Record<string, SchemaDefinition> | null {
  const cache = readCache(projectRoot);
  if (!cache?.hash.startsWith(`v${RESOLVER_VERSION}:`)) return null;
  const modelsDir = findModelsDir(projectRoot);
  const files = modelsDir ? collectTsFiles(modelsDir) : [];
  return files.length && cache.hash !== cacheKey(files) ? null : cache.schemas;
}

// ─── Main ────────────────────────────────────────────────────────────────────

/**
 * Gives each model its schema, unless it has one, and turns the `{ type: "Name" }` that JSON holds
 * for a ref into the model of that name.
 */
export function attachSchemas(
  schemas: Record<string, SchemaDefinition>,
  models: readonly ModelConstructor[],
): void {
  const named = new Map([
    ...models.map((model) => [model.type, model] as const),
    ...models.map((model) => [model.name, model] as const),
  ]);
  for (const model of models) {
    const schema = (model.__schema ??= schemas[model.type]);
    for (const [key, column] of Object.entries(schema ?? {})) {
      if (typeof column !== "object" || column.kind !== "ref") continue;
      const target = named.get(column.target.type);
      schema![key] = target ? { kind: "ref", target } : "string";
    }
  }
}

export async function generateSchemas(
  models: ModelConstructor[],
  { projectRoot, modelsPath, force }: GenerateOptions,
): Promise<GenerateResult> {
  const parcaeDir = ensureParcaeDir(projectRoot);
  const modelsDir = findModelsDir(projectRoot, modelsPath);
  const files = modelsDir ? collectTsFiles(modelsDir) : [];
  if (!files.length) {
    log.warn("No model sources found. No schemas resolved.");
    return { schemas: new Map(), cached: false };
  }

  const hash = cacheKey(files);
  const cache = readCache(projectRoot);
  const isCached = !force && cache?.hash === hash;
  let schemas = isCached ? cache.schemas : {};
  if (!isCached) {
    log.info(`Resolving schemas from ${files.length} source file(s)...`);
    const resolver = new SchemaResolver(findTsConfig(modelsDir!));
    schemas = Object.fromEntries(resolver.resolveFromFiles(models, files));
    // Written before the refs become models, which JSON cannot hold.
    writeFileSync(join(parcaeDir, "schema.json"), JSON.stringify({ hash, schemas }, null, 2));
  }
  for (const model of models) model.__schema = schemas[model.type] ?? model.__schema;
  attachSchemas(schemas, models);
  return { schemas: new Map(Object.entries(schemas)), cached: isCached };
}

function findTsConfig(from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const path = join(dir, "tsconfig.json");
    if (existsSync(path)) return path;
    if (dirname(dir) === dir) return undefined;
  }
}
