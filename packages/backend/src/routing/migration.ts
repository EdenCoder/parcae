/**
 * Changes to the schema or the data that `ensureAllTables()` cannot make: renames, new column types,
 * backfills, constraints on rows that break them.
 *
 * Each migration runs once for each database, in the order of the names, so start a name with its
 * date. It runs before `ensureAllTables()`, in a transaction, and one process at a time does it.
 *
 * @example
 * migration("20260401-rename-type-columns", async ({ db }) => {
 *   await db.raw(`ALTER TABLE activities RENAME COLUMN "type" TO "activityType"`);
 * });
 *
 * @example A statement that cannot run in a transaction. Make it safe to run again.
 * migration("20260402-search-index", { transaction: false }, async ({ db }) => {
 *   await db.raw(`CREATE INDEX CONCURRENTLY IF NOT EXISTS posts_body_trgm
 *                 ON posts USING gin (body gin_trgm_ops)`);
 * });
 *
 * @example A column that the model declares and the table does not have yet
 * migration("20260423-backfill-slug", async ({ db, ensureModel }) => {
 *   await ensureModel(Post);
 *   await db.raw(`UPDATE posts SET slug = lower(title) WHERE slug IS NULL`);
 * });
 */

import type { Knex } from "knex";
import type { ModelConstructor } from "@parcae/model";
import type { Engine } from "../adapters/engine";
import type { log as logger } from "../logger";

export type { Engine };

export interface MigrationContext {
  /**
   * The migration's transaction, unless `{ transaction: false }`. Write SQL and do not call models:
   * a model may later be renamed or removed, and the migration must still be correct.
   */
  db: Knex;
  /** Tells AlloyDB from stock Postgres. */
  engine: Engine;
  log: typeof logger;
  /** Makes the model's table and declared columns now. The change rolls back with the migration. */
  ensureModel: (modelClass: ModelConstructor) => Promise<void>;
}

export type MigrationHandler = (
  ctx: MigrationContext,
) => Promise<void> | void;

export interface MigrationOptions {
  /** Default: `true`. */
  transaction?: boolean;
  /** Kept in `parcae_migration_meta`. */
  description?: string;
}

export interface MigrationEntry {
  name: string;
  up: MigrationHandler;
  transaction: boolean;
  description: string | null;
  /** The file, for the checksum. `discoverMigrations()` sets it; null for one registered elsewhere. */
  path: string | null;
}

const registered: MigrationEntry[] = [];

/** The registered migrations in the order they run. */
export function getMigrations(): MigrationEntry[] {
  return [...registered].sort((a, b) => a.name.localeCompare(b.name));
}

/** @internal The registry in the order of registration, which tells discovery what each file added. */
export function _getInsertionOrdered(): MigrationEntry[] {
  return registered;
}

export function clearMigrations(): void {
  registered.length = 0;
}

export function migration(
  name: string,
  handler: MigrationHandler,
): MigrationEntry;
export function migration(
  name: string,
  options: MigrationOptions,
  handler: MigrationHandler,
): MigrationEntry;
export function migration(
  name: string,
  ...args: [MigrationHandler] | [MigrationOptions, MigrationHandler]
): MigrationEntry {
  if (name.trim() === "") {
    throw new Error("[parcae/migration] name must be a non-empty string");
  }
  if (name !== name.trim()) {
    throw new Error(
      `[parcae/migration] name must not have leading/trailing whitespace: "${name}"`,
    );
  }
  if (registered.some((m) => m.name === name)) {
    throw new Error(`[parcae/migration] duplicate migration name: "${name}"`);
  }

  const [options, handler] = args.length === 1 ? [{}, args[0]] : args;
  const entry: MigrationEntry = {
    name,
    up: handler,
    transaction: options.transaction ?? true,
    description: options.description ?? null,
    path: null,
  };
  registered.push(entry);
  return entry;
}
