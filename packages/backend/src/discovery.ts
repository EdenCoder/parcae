/** Finds and imports the files of an app's folders. Importing one registers its routes, hooks, jobs, crons and migrations. */

import { existsSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ModelConstructor } from "@parcae/model";
import { log } from "./logger";

/** The `.ts` and `.js` files of `dir`, by path. A name that starts with `.` or `_` is private to its folder. */
export function moduleFiles(dir: string, recursive = false): string[] {
  const root = resolve(dir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive, withFileTypes: true })
    .filter((entry) => entry.isFile() && /^[^._].*(?<!\.d)\.[jt]s$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => !file.slice(root.length).includes("node_modules"))
    .sort((a, b) => a.localeCompare(b));
}

/** An `index` file re-exports its folder, so it registers nothing of its own. */
export const isIndex = (file: string): boolean => /^index\.[jt]s$/.test(basename(file));

/** Without one of its files an app would start, look healthy and do less, so a failed import stops it. */
export async function importModule(file: string): Promise<Record<string, unknown>> {
  try {
    return await import(pathToFileURL(file).href);
  } catch (cause) {
    throw new Error(`Cannot import ${file}: ${cause instanceof Error ? cause.message : cause}`, { cause });
  }
}

/** Imports every file under `dir` and returns how many there are. */
export async function importModules(dir: string): Promise<number> {
  const files = moduleFiles(dir, true).filter((file) => !isIndex(file));
  for (const file of files) await importModule(file);
  return files.length;
}

/** Every export of the files in `dir` that has a `static type`. */
export async function discoverModels(dir: string): Promise<ModelConstructor[]> {
  const files = moduleFiles(dir);
  if (files.length === 0) log.warn(`No model files in ${resolve(dir)}`);
  const exported: unknown[] = [];
  for (const file of files) exported.push(...Object.values(await importModule(file)));
  return exported.filter(
    (value): value is ModelConstructor =>
      typeof value === "function" && Boolean((value as Partial<ModelConstructor>).type),
  );
}

/** Dedupe re-exported constructors and reject ambiguous model type ownership. */
export function normalizeModels(discovered: readonly ModelConstructor[]): ModelConstructor[] {
  const byType = new Map<string, ModelConstructor>();
  for (const model of discovered) {
    if ((byType.get(model.type) ?? model) !== model) {
      throw new Error(`Distinct model constructors declare the same type "${model.type}"`);
    }
    byType.set(model.type, model);
  }
  return [...byType.values()];
}
