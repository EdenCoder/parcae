/** Imports a directory of migration files. */

import { importModule, isIndex, moduleFiles } from "../discovery";
import { log } from "../logger";
import { _getInsertionOrdered, type MigrationEntry } from "../routing/migration";

/** Imports every migration file of `dir` and marks what each one registers with its path, for the checksum. */
export async function discoverMigrations(dir: string): Promise<MigrationEntry[]> {
  const registered = _getInsertionOrdered();
  const first = registered.length;
  for (const file of moduleFiles(dir).filter((file) => !isIndex(file))) {
    const before = registered.length;
    await importModule(file);
    if (registered.length === before) {
      log.warn(`${file} registers no migration; it must call migration()`);
    }
    for (const entry of registered.slice(before)) entry.path = file;
  }
  return registered.slice(first);
}
