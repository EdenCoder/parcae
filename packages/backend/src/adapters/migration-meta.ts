/** `parcae_migration_meta`: what Knex's own migration table does not record. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Knex } from "knex";
import { log } from "../logger";
import type { MigrationEntry } from "../routing/migration";

export const META_TABLE = "parcae_migration_meta";

export interface MigrationMetaRow {
  name: string;
  checksum: string;
  description: string | null;
  durationMs: number;
  /** The statements that write, DDL too. */
  writes: number;
  /** The rows those statements changed. DDL has no count. */
  rowsAffected: number;
  /** ISO 8601. */
  appliedAt: string;
}

/** Concurrent CREATE TABLE IF NOT EXISTS statements can race in PostgreSQL's type catalog. */
export async function ensureMetaTable(db: Knex): Promise<void> {
  await db.transaction(async (trx) => {
    await trx.raw("select pg_advisory_xact_lock(hashtext(current_schema()), hashtext(?))", [
      META_TABLE,
    ]);
    await trx.raw(`
      CREATE TABLE IF NOT EXISTS "${META_TABLE}" (
        "name"         VARCHAR(512) PRIMARY KEY,
        "checksum"     VARCHAR(64)  NOT NULL,
        "description"  TEXT,
        "durationMs"   INTEGER      NOT NULL,
        "writes"       INTEGER      NOT NULL DEFAULT 0,
        "rowsAffected" INTEGER      NOT NULL DEFAULT 0,
        "appliedAt"    VARCHAR(32)  NOT NULL
      )
    `);

    const columns = await trx(META_TABLE).columnInfo();
    for (const name of ["writes", "rowsAffected"]) {
      if (columns[name]) continue;
      await trx.schema.alterTable(META_TABLE, (table) => {
        table.integer(name).notNullable().defaultTo(0);
      });
    }
  });
}

/**
 * The sha256 of a file as hex, or `""` for a migration that has no file. An unreadable file throws:
 * an empty answer would pass the checksum test.
 */
export function sha256File(path: string | null): string {
  if (!path) return "";
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `[parcae] cannot read migration file for checksum: ${path} — ${reason}`,
    );
  }
  return createHash("sha256").update(buf).digest("hex");
}

/** Writes the row, or replaces the one a failed run left. */
export async function writeMetaRow(db: Knex, row: MigrationMetaRow): Promise<void> {
  await db(META_TABLE).insert(row).onConflict("name").merge();
}

/** The rows by migration name. */
export async function readMetaRows(db: Knex): Promise<Map<string, MigrationMetaRow>> {
  const rows = await db<MigrationMetaRow>(META_TABLE).select("*");
  return new Map(rows.map((r) => [r.name, r]));
}

/** The files of applied migrations that no longer match the checksum of their run. */
export class MigrationChecksumError extends Error {
  constructor(
    public readonly drifted: readonly {
      readonly name: string;
      readonly path: string;
      readonly expected: string;
      readonly actual: string;
    }[],
  ) {
    const lines = drifted
      .map(
        (d) =>
          `  - ${d.name}\n      source:   ${d.path}\n      expected: ${d.expected}\n      actual:   ${d.actual}`,
      )
      .join("\n");
    super(
      `[parcae] migration checksum drift — ${drifted.length} migration(s) ` +
        `have been edited after they were applied:\n${lines}\n\n` +
        `Revert the edits or, if you know what you're doing, start with ` +
        `PARCAE_ALLOW_CHECKSUM_DRIFT=true.`,
    );
    this.name = "MigrationChecksumError";
  }
}

/** Throws `MigrationChecksumError` when an applied migration's file was edited; `allowDrift` only logs it. */
export function verifyChecksums(
  entries: readonly MigrationEntry[],
  meta: Map<string, MigrationMetaRow>,
  allowDrift: boolean,
): void {
  const drifted = entries.flatMap(({ name, path }) => {
    const expected = meta.get(name)?.checksum;
    if (!path || !expected) return [];
    const actual = sha256File(path);
    return actual === expected ? [] : [{ name, path, expected, actual }];
  });
  if (drifted.length === 0) return;
  if (!allowDrift) throw new MigrationChecksumError(drifted);
  for (const { name, expected, actual } of drifted) {
    log.warn(
      `[parcae] checksum drift bypassed for "${name}" — ` +
        `expected ${expected.slice(0, 12)}…, actual ${actual.slice(0, 12)}…`,
    );
  }
}

// ── Statement classifier ──────────────────────────────────────────────────

const WRITE_PREFIX =
  /^\s*(INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE|VACUUM|REINDEX|COMMENT|GRANT|REVOKE|ANALYZE|REFRESH|CLUSTER|LOCK)\b/i;

const READ_PREFIX = /^\s*(SELECT|WITH|VALUES|SHOW|EXPLAIN)\b/i;

const NOISE_PREFIX =
  /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET|RESET|DEALLOCATE|DISCARD|LISTEN|UNLISTEN|NOTIFY|START TRANSACTION)\b/i;

/** What a statement does, by its first keyword. */
export function classifyStatement(sql: string): "write" | "read" | "noise" {
  if (NOISE_PREFIX.test(sql)) return "noise";
  if (WRITE_PREFIX.test(sql)) return "write";
  if (READ_PREFIX.test(sql)) return "read";
  // Unknown statement — default to "write" so we don't hide effects.
  log.debug(
    `[parcae] unknown statement kind, counting as write: ${sql.slice(0, 120)}`,
  );
  return "write";
}

/** The rows a statement changed: null when Postgres does not say, as for DDL. */
export function rowCountOf(response: unknown): number | null {
  const count = (response as { rowCount?: unknown } | null | undefined)?.rowCount;
  return typeof count === "number" ? count : null;
}
