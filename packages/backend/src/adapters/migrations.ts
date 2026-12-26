/**
 * Runs the app's migrations through Knex's migrator, with what `migration()` registered in place of
 * the files Knex would look for. `parcae_migration_meta` keeps beside Knex's own table what Knex does
 * not: the checksum that shows an edit to an applied file, and what each migration did.
 *
 * Knex's row, the meta row and the migration's own changes commit together. A `{ transaction: false }`
 * migration has already committed when its meta row is written, so it must be safe to run again.
 */

import type { Knex } from "knex";
import { log } from "../logger";
import { getMigrations, type MigrationEntry } from "../routing/migration";
import {
  classifyStatement,
  ensureMetaTable,
  readMetaRows,
  rowCountOf,
  sha256File,
  verifyChecksums,
  writeMetaRow,
  type MigrationMetaRow,
} from "./migration-meta";
import type { BackendAdapter } from "./model";

export const MIGRATIONS_TABLE = "parcae_migrations";

/** Counts the writes that run through `knex` and the rows they change, until `detach()`. */
function attachEffectTracking(knex: Knex): {
  detach(): { writes: number; rowsAffected: number };
} {
  let writes = 0;
  let rowsAffected = 0;
  const sqlById = new Map<string, string>();

  const onQuery = (q: { __knexQueryUid?: string; sql?: string }) => {
    if (!q.sql || !q.__knexQueryUid) return;
    sqlById.set(q.__knexQueryUid, q.sql);
  };
  const onResponse = (
    response: unknown,
    q: { __knexQueryUid?: string; sql?: string; response?: unknown },
  ) => {
    const sql = (q.__knexQueryUid && sqlById.get(q.__knexQueryUid)) || q.sql || "";
    if (!sql || classifyStatement(sql) !== "write") return;
    writes += 1;
    // Knex has already turned `response` into rows; the driver's own answer has the count.
    rowsAffected += rowCountOf(q.response) ?? rowCountOf(response) ?? 0;
  };

  knex.on("query", onQuery);
  knex.on("query-response", onResponse);

  return {
    detach() {
      knex.removeListener("query", onQuery);
      knex.removeListener("query-response", onResponse);
      return { writes, rowsAffected };
    },
  };
}

/**
 * The meta row of a `{ transaction: false }` migration, whose own change has already committed. It
 * tries twice, then says how to repair the table by hand and fails the migration.
 *
 * `writer` is for tests.
 */
export async function writeMetaRowWithRetry(
  db: Knex,
  row: MigrationMetaRow,
  writer: (db: Knex, row: MigrationMetaRow) => Promise<void> = writeMetaRow,
): Promise<void> {
  try {
    await writer(db, row);
    return;
  } catch (err) {
    log.warn(
      `[parcae] meta write for non-tx migration "${row.name}" failed, retrying in 100ms — ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  await new Promise((r) => setTimeout(r, 100));
  try {
    await writer(db, row);
  } catch (err) {
    log.error(
      `[parcae] meta write for non-tx migration "${row.name}" failed on retry — ` +
        `the schema change has ALREADY committed but parcae_migration_meta has no row. ` +
        `Manual recovery: insert a row into parcae_migration_meta matching the succeeded migration. ` +
        `Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
}

async function apply(entry: MigrationEntry, adapter: BackendAdapter, db: Knex): Promise<void> {
  const tracker = attachEffectTracking(db);
  const started = performance.now();
  let effect: { writes: number; rowsAffected: number };
  try {
    await entry.up({
      db,
      engine: adapter.engine,
      log,
      ensureModel: (modelClass) => adapter.ensureTable(modelClass, { knex: db }),
    });
  } finally {
    effect = tracker.detach();
  }
  const write = entry.transaction ? writeMetaRow : writeMetaRowWithRetry;
  await write(db, {
    name: entry.name,
    checksum: sha256File(entry.path),
    description: entry.description,
    durationMs: Math.round(performance.now() - started),
    ...effect,
    appliedAt: new Date().toISOString(),
  });
}

function migrationSource(
  entries: MigrationEntry[],
  adapter: BackendAdapter,
): Knex.MigrationSource<MigrationEntry> {
  return {
    getMigrations: async () => entries,
    getMigrationName: (entry) => entry.name,
    getMigration: async (entry) => {
      // Knex reads `config.transaction`, which its type leaves out.
      const migration: Knex.Migration & { config: { transaction: boolean } } = {
        config: { transaction: entry.transaction },
        up: (db) => apply(entry, adapter, db),
        // Knex refuses a migration without one.
        down: async () => {
          throw new Error(`[parcae] "${entry.name}" cannot be undone; write a new migration`);
        },
      };
      return migration;
    },
  };
}

function effectOf({ writes, rowsAffected }: MigrationMetaRow): string {
  if (writes === 0) return "read-only";
  if (rowsAffected === 0) return "no rows changed";
  return rowsAffected === 1 ? "1 row" : `${rowsAffected} rows`;
}

/**
 * Runs the registered migrations that this database has not had, and returns their names.
 *
 * Throws when the file of an applied migration was edited, unless `allowChecksumDrift`. A migration
 * that throws ends the run and rolls back with those that share its transaction.
 */
export async function runMigrations(
  adapter: BackendAdapter,
  { allowChecksumDrift = false } = {},
): Promise<string[]> {
  const entries = getMigrations();
  if (entries.length === 0) return [];
  const db: Knex = adapter.write;

  await ensureMetaTable(db);
  verifyChecksums(entries, await readMetaRows(db), allowChecksumDrift);

  log.info(`Running migrations — ${entries.length} registered`);
  const [, applied]: [number, string[]] = await db.migrate.latest({
    tableName: MIGRATIONS_TABLE,
    migrationSource: migrationSource(entries, adapter),
  });

  const meta = await readMetaRows(db);
  for (const name of applied) {
    const row = meta.get(name)!;
    log.success(`Applied migration: ${name} (${row.durationMs}ms, ${effectOf(row)})`);
  }
  log.info(
    `Migrations complete — ${applied.length} applied, ${entries.length - applied.length} already up to date`,
  );
  return applied;
}
