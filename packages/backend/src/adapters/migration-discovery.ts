/** Imports a directory of migration files, for `createApp()` and the CLI alike. */

import { importModule, isIndex, moduleFiles } from "../discovery";
import { log } from "../logger";
import { _getInsertionOrdered, type MigrationEntry } from "../routing/migration";

/** The migration files of `dir`, in the order they run. */
export function listMigrationFiles(dir: string): string[] {
  return moduleFiles(dir).filter((file) => !isIndex(file));
}

/** Imports every migration file of `dir` and marks what each one registers with its path, for the checksum. */
export async function discoverMigrations(dir: string): Promise<MigrationEntry[]> {
  const registered = _getInsertionOrdered();
  const first = registered.length;
  for (const file of listMigrationFiles(dir)) {
    const before = registered.length;
    await importModule(file);
    if (registered.length === before) {
      log.warn(`${file} registers no migration; it must call migration()`);
    }
    for (const entry of registered.slice(before)) entry.path = file;
  }
  return registered.slice(first);
}
