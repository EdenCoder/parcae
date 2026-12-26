/**
 * The migration() registry and the runner.
 *
 * Database-backed cases run against an isolated Postgres schema when
 * PARCAE_TEST_DATABASE_URL is available.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_TABLE, runMigrations, writeMetaRowWithRetry } from "../adapters/migrations";
import type { MigrationMetaRow } from "../adapters/migration-meta";
import { BackendAdapter } from "../adapters/model";
import { clearMigrations, getMigrations, migration } from "../routing/migration";
import {
  createPostgresTestDatabase,
  describePostgres,
  type PostgresTestDatabase,
} from "./postgres-test";

describe("migration() registration", () => {
  beforeEach(() => clearMigrations());
  afterEach(() => clearMigrations());

  it("registers a migration with just a handler", () => {
    migration("001-init", async () => {});
    expect(getMigrations()).toHaveLength(1);
    expect(getMigrations()[0]!.name).toBe("001-init");
    expect(getMigrations()[0]!.transaction).toBe(true);
  });

  it("registers a migration with options", () => {
    migration("002-foo", { transaction: false, description: "why" }, async () => {});
    expect(getMigrations()).toMatchObject([{ transaction: false, description: "why" }]);
  });

  it("sorts lexicographically regardless of registration order", () => {
    migration("003-c", async () => {});
    migration("001-a", async () => {});
    migration("002-b", async () => {});
    expect(getMigrations().map((m) => m.name)).toEqual([
      "001-a",
      "002-b",
      "003-c",
    ]);
  });

  it("rejects empty names", () => {
    expect(() => migration("", async () => {})).toThrow(/non-empty string/);
    expect(() => migration("   ", async () => {})).toThrow(/non-empty string/);
  });

  it("rejects names with surrounding whitespace", () => {
    expect(() => migration(" foo", async () => {})).toThrow(/whitespace/);
    expect(() => migration("foo ", async () => {})).toThrow(/whitespace/);
  });

  it("rejects duplicate names at registration time", () => {
    migration("001-dup", async () => {});
    expect(() => migration("001-dup", async () => {})).toThrow(/duplicate/);
  });
});

describePostgres("runMigrations", () => {
  let db: Knex;
  let adapter: BackendAdapter;
  let database: PostgresTestDatabase;

  beforeEach(async () => {
    clearMigrations();
    database = await createPostgresTestDatabase();
    db = database.db;
    adapter = new BackendAdapter({ read: db, write: db });
  });

  afterEach(async () => {
    clearMigrations();
    await database.close();
  });

  it("is a no-op with no registered migrations", async () => {
    expect(await runMigrations(adapter)).toEqual([]);
    expect(await db.schema.hasTable(MIGRATIONS_TABLE)).toBe(false);
  });

  it("runs migrations in lexicographic order", async () => {
    const calls: string[] = [];
    migration("002-second", async ({ db }) => {
      calls.push("second");
      await db.schema.createTable("t2", (t) => t.string("id"));
    });
    migration("001-first", async ({ db }) => {
      calls.push("first");
      await db.schema.createTable("t1", (t) => t.string("id"));
    });

    const applied = await runMigrations(adapter);

    expect(calls).toEqual(["first", "second"]);
    expect(applied).toEqual(["001-first", "002-second"]);
    expect(await db.schema.hasTable("t1")).toBe(true);
    expect(await db.schema.hasTable("t2")).toBe(true);
  });

  it("tracks applied migrations so they don't re-run", async () => {
    let runs = 0;
    migration("001-once", async () => {
      runs++;
    });

    await runMigrations(adapter);
    await runMigrations(adapter);

    expect(runs).toBe(1);

    // State table exists with the applied entry
    expect(await db.schema.hasTable(MIGRATIONS_TABLE)).toBe(true);
    const rows = await db(MIGRATIONS_TABLE).select("name");
    expect(rows.map((r) => r.name)).toEqual(["001-once"]);
  });

  it("uses the parcae_migrations table name (namespaced from knex default)", async () => {
    migration("001-init", async () => {});
    await runMigrations(adapter);
    expect(await db.schema.hasTable("parcae_migrations")).toBe(true);
    expect(await db.schema.hasTable("knex_migrations")).toBe(false);
  });

  it("rolls back inside a transaction on failure (default)", async () => {
    migration("001-fail", async ({ db }) => {
      await db.schema.createTable("should_not_exist", (t) =>
        t.string("id"),
      );
      throw new Error("boom");
    });

    await expect(
      runMigrations(adapter),
    ).rejects.toThrow();

    // Transaction should have rolled back the createTable
    expect(await db.schema.hasTable("should_not_exist")).toBe(false);
  });

  it("halts subsequent migrations when an earlier one fails", async () => {
    migration("001-fail", async () => {
      throw new Error("boom");
    });
    const laterCalls = vi.fn(async () => {});
    migration("002-later", laterCalls);

    await expect(
      runMigrations(adapter),
    ).rejects.toThrow();

    expect(laterCalls).not.toHaveBeenCalled();
  });

  it("records effect: read-only migration writes writes=0, rowsAffected=0", async () => {
    migration("001-probe-only", async ({ db }) => {
      // Only probes — simulates Freia's idempotent `SELECT FROM information_schema` guard
      const r = await db.raw("SELECT 1 AS n");
      void r;
    });

    await runMigrations(adapter);

    const rows = await db("parcae_migration_meta").select("*");
    expect(rows[0]!.writes).toBe(0);
    expect(rows[0]!.rowsAffected).toBe(0);
  });

  it("records effect: DDL-only migration has writes>0 but rowsAffected=0", async () => {
    migration("001-ddl-only", async ({ db }) => {
      await db.schema.createTable("effect_ddl", (t) => t.string("id").primary());
    });

    await runMigrations(adapter);

    const rows = await db("parcae_migration_meta").select("*");
    expect(rows[0]!.writes).toBeGreaterThan(0);
    expect(rows[0]!.rowsAffected).toBe(0);
  });

  it("records effect: data migration counts rowsAffected", async () => {
    await db.schema.createTable("effect_data", (t) => {
      t.string("id").primary();
      t.string("name");
    });
    await db("effect_data").insert([
      { id: "a", name: "old" },
      { id: "b", name: "old" },
      { id: "c", name: "keep" },
    ]);

    migration("001-update-rows", async ({ db }) => {
      await db("effect_data").where({ name: "old" }).update({ name: "new" });
    });

    await runMigrations(adapter);

    const rows = await db("parcae_migration_meta").select("*");
    expect(rows[0]!.writes).toBe(1);
    expect(rows[0]!.rowsAffected).toBe(2); // only "old" rows updated
  });

  it("effect counters are scoped per migration — no cross-contamination", async () => {
    await db.schema.createTable("effect_iso", (t) => {
      t.string("id").primary();
      t.string("tag");
    });

    migration("001-seed", async ({ db }) => {
      await db("effect_iso").insert([
        { id: "a", tag: "x" },
        { id: "b", tag: "x" },
      ]);
    });
    migration("002-noop", async ({ db }) => {
      // Probe only
      await db("effect_iso").count("* as n").first();
    });

    await runMigrations(adapter);

    const rows = await db("parcae_migration_meta").select("*").orderBy("name");
    expect(rows[0]!.name).toBe("001-seed");
    expect(rows[0]!.writes).toBe(1);
    expect(rows[0]!.rowsAffected).toBe(2);
    expect(rows[1]!.name).toBe("002-noop");
    expect(rows[1]!.writes).toBe(0);
    expect(rows[1]!.rowsAffected).toBe(0);
  });

  it("passes engine through to migration context", async () => {
    let seenEngine: string | null = null;
    migration("001-probe", async ({ engine }) => {
      seenEngine = engine;
    });
    adapter.engine = "alloydb";
    await runMigrations(adapter);
    expect(seenEngine).toBe("alloydb");
  });

  it("records what it ran", async () => {
    migration("001-probe", { description: "probe" }, async () => {});
    await runMigrations(adapter);
    expect(await db("parcae_migration_meta").select("*")).toMatchObject([
      { name: "001-probe", description: "probe", checksum: "", durationMs: expect.any(Number) },
    ]);
  });

  it("refuses to run when the file of an applied migration was edited", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "parcae-migration-")), "001-edited.ts");
    writeFileSync(path, "first");
    migration("001-edited", async () => {}).path = path;
    await runMigrations(adapter);

    writeFileSync(path, "second");
    await expect(runMigrations(adapter)).rejects.toThrow(/PARCAE_ALLOW_CHECKSUM_DRIFT/);
    await expect(runMigrations(adapter, { allowChecksumDrift: true })).resolves.toEqual([]);
  });

  it("lets a migration opt out of the transaction", async () => {
    // With transaction: false, successful DDL is not wrapped in a transaction.
    migration(
      "001-no-tx",
      { transaction: false },
      async ({ db }) => {
        await db.schema.createTable("no_tx", (t) => t.string("id"));
      },
    );

    await runMigrations(adapter);
    expect(await db.schema.hasTable("no_tx")).toBe(true);
  });
});

describe("writeMetaRowWithRetry (non-tx meta atomicity)", () => {
  const row: MigrationMetaRow = {
    name: "some-migration",
    checksum: "a".repeat(64),
    description: null,
    durationMs: 1,
    writes: 0,
    rowsAffected: 0,
    appliedAt: new Date().toISOString(),
  };

  afterEach(() => vi.restoreAllMocks());

  it("returns after a successful first attempt", async () => {
    const writer = vi.fn().mockResolvedValue(undefined);
    await writeMetaRowWithRetry({} as Knex, row, writer);
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it("retries once on failure, succeeds on retry, and warns", async () => {
    const warn = vi.spyOn(console, "log").mockImplementation(() => {});
    const writer = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(undefined);

    await writeMetaRowWithRetry({} as Knex, row, writer);

    expect(writer).toHaveBeenCalledTimes(2);
    const warnCalls = warn.mock.calls.flat().join(" ");
    expect(warnCalls).toMatch(/retrying/);
  });

  it("rethrows on second failure and logs error with manual-recovery hint", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const writer = vi.fn().mockRejectedValue(new Error("persistent failure"));

    await expect(
      writeMetaRowWithRetry({} as Knex, row, writer),
    ).rejects.toThrow(/persistent failure/);
    expect(writer).toHaveBeenCalledTimes(2);
    const errCalls = errorLog.mock.calls.flat().join(" ");
    expect(errCalls).toMatch(/Manual recovery/);
  });
});

describePostgres("MigrationContext.ensureModel", () => {
  class ProbeModel {
    static type = "probeitem";
    static __schema = {
      name: "string" as const,
      count: "integer" as const,
    };
  }

  let db: Knex;
  let adapter: BackendAdapter;
  let database: PostgresTestDatabase;

  beforeEach(async () => {
    clearMigrations();
    database = await createPostgresTestDatabase();
    db = database.db;
    adapter = new BackendAdapter({ read: db, write: db });
  });

  afterEach(async () => {
    clearMigrations();
    await database.close();
  });

  it("creates model-declared columns when called from a migration", async () => {
    migration("001-backfill-probe", async ({ db, ensureModel }) => {
      await ensureModel(ProbeModel as any);
      // Column declared on __schema should now exist — backfill is safe.
      await db("probeitems").insert({
        id: "row-1",
        name: "seeded",
        count: 42,
        data: "{}",
      });
    });

    await runMigrations(adapter);

    expect(await db.schema.hasTable("probeitems")).toBe(true);
    expect(await db.schema.hasColumn("probeitems", "name")).toBe(true);
    expect(await db.schema.hasColumn("probeitems", "count")).toBe(true);

    const rows = await db("probeitems").select("*");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toBe("seeded");
    expect(rows[0]!.count).toBe(42);
  });

  it("is idempotent — re-running a migration that calls ensureModel is a no-op", async () => {
    // Pre-create the table with the model's columns to mimic a schema that's
    // already been ensured. ensureModel() should detect and skip.
    await db.schema.createTable("probeitems", (t) => {
      t.string("id").primary();
      t.string("name");
      t.integer("count");
      t.text("data");
      t.datetime("createdAt");
      t.datetime("updatedAt");
      t.string("tmp", 2048).nullable();
    });

    migration("001-idempotent", async ({ ensureModel }) => {
      await ensureModel(ProbeModel as any);
    });

    await expect(
      runMigrations(adapter),
    ).resolves.toBeDefined();
  });

  it("rolls back ensureModel DDL when the migration fails inside its transaction", async () => {
    migration("001-fail-after-ensure", async ({ ensureModel }) => {
      await ensureModel(ProbeModel as any);
      // DDL committed inside the tx — if ensureModel threads the tx handle,
      // the throw below must roll back the column adds too.
      throw new Error("boom");
    });

    await expect(
      runMigrations(adapter),
    ).rejects.toThrow(/boom/);

    // Table must not exist: the tx rolled back the createTable from ensureModel.
    expect(await db.schema.hasTable("probeitems")).toBe(false);
  });
});
