/**
 * Tests for the parcae_migration_meta table + checksum verification.
 */

import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MigrationChecksumError,
  META_TABLE,
  classifyStatement,
  ensureMetaTable,
  rowCountOf,
  readMetaRows,
  sha256File,
  verifyChecksums,
  writeMetaRow,
} from "../adapters/migration-meta";
import type { MigrationEntry } from "../routing/migration";
import {
  createPostgresTestDatabase,
  describePostgres,
  type PostgresTestDatabase,
} from "./postgres-test";

function tempFile(content = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "parcae-meta-"));
  const path = join(dir, "fixture.txt");
  writeFileSync(path, content, "utf8");
  return path;
}

function makeEntry(overrides: Partial<MigrationEntry> = {}): MigrationEntry {
  return {
    name: overrides.name ?? "m",
    up: overrides.up ?? (async () => {}),
    transaction: overrides.transaction ?? true,
    description: overrides.description ?? null,
    path: overrides.path ?? null,
  };
}

import type { MigrationMetaRow } from "../adapters/migration-meta";
function makeMeta(
  overrides: Partial<MigrationMetaRow> & Pick<MigrationMetaRow, "name"> = {
    name: "m",
  },
): MigrationMetaRow {
  return {
    name: overrides.name,
    checksum: overrides.checksum ?? "",
    description: overrides.description ?? null,
    durationMs: overrides.durationMs ?? 0,
    writes: overrides.writes ?? 0,
    rowsAffected: overrides.rowsAffected ?? 0,
    appliedAt: overrides.appliedAt ?? new Date().toISOString(),
  };
}

describe("sha256File", () => {
  it("returns a 64-char hex string for existing files", () => {
    const path = tempFile("hello world");
    const hash = sha256File(path);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns empty string for null path", () => {
    expect(sha256File(null)).toBe("");
  });

  it("throws for missing files (prevents silent drift bypass)", () => {
    expect(() => sha256File("/nonexistent/path")).toThrow(
      /cannot read migration file for checksum/,
    );
  });

  it("throws for unreadable files (prevents chmod-bypass)", () => {
    const path = tempFile("some content");
    // Make the file unreadable. On systems that ignore chmod for root, we
    // skip rather than fail.
    try {
      require("node:fs").chmodSync(path, 0o000);
    } catch {
      return;
    }
    // Verify the chmod actually denied access before asserting.
    try {
      require("node:fs").readFileSync(path);
      // Read succeeded — user is likely root. Skip the assertion.
      return;
    } catch {
      // Good — read failed. Now sha256File should throw too.
    }
    try {
      expect(() => sha256File(path)).toThrow(
        /cannot read migration file for checksum/,
      );
    } finally {
      require("node:fs").chmodSync(path, 0o644);
    }
  });

  it("differs when content differs", () => {
    const a = tempFile("a");
    const b = tempFile("b");
    expect(sha256File(a)).not.toBe(sha256File(b));
  });
});

describePostgres("ensureMetaTable", () => {
  let db: Knex;
  let database: PostgresTestDatabase;
  beforeEach(async () => {
    database = await createPostgresTestDatabase();
    db = database.db;
  });
  afterEach(() => database.close());

  it("creates the table if absent", async () => {
    expect(await db.schema.hasTable(META_TABLE)).toBe(false);
    await ensureMetaTable(db);
    expect(await db.schema.hasTable(META_TABLE)).toBe(true);
  });

  it("is idempotent", async () => {
    await ensureMetaTable(db);
    await ensureMetaTable(db);
    expect(await db.schema.hasTable(META_TABLE)).toBe(true);
  });

  it("uses the expected columns", async () => {
    await ensureMetaTable(db);
    await writeMetaRow(
      db,
      makeMeta({
        name: "x",
        checksum: "a".repeat(64),
        description: "desc",
        durationMs: 42,
        writes: 3,
        rowsAffected: 5,
      }),
    );
    const rows = await readMetaRows(db);
    const row = rows.get("x")!;
    expect(row.checksum).toBe("a".repeat(64));
    expect(row.description).toBe("desc");
    expect(row.durationMs).toBe(42);
    expect(row.writes).toBe(3);
    expect(row.rowsAffected).toBe(5);
  });

  it("initializes one table when replicas start together", async () => {
    await expect(
      Promise.all([
        ensureMetaTable(db),
        ensureMetaTable(db),
        ensureMetaTable(db),
      ]),
    ).resolves.not.toThrow();
    expect(await db.schema.hasTable(META_TABLE)).toBe(true);
  });
});

describePostgres("writeMetaRow upsert", () => {
  let db: Knex;
  let database: PostgresTestDatabase;
  beforeEach(async () => {
    database = await createPostgresTestDatabase();
    db = database.db;
    await ensureMetaTable(db);
  });
  afterEach(() => database.close());

  it("is idempotent on duplicate keys (onConflict merge)", async () => {
    const row = makeMeta({
      name: "x",
      checksum: "a".repeat(64),
      description: "first",
      durationMs: 1,
      appliedAt: "2026-01-01T00:00:00.000Z",
    });
    await writeMetaRow(db, row);
    await writeMetaRow(db, { ...row, description: "updated", durationMs: 2 });
    const meta = await readMetaRows(db);
    const got = meta.get("x")!;
    expect(got.description).toBe("updated");
    expect(got.durationMs).toBe(2);
  });
});

describe("verifyChecksums", () => {
  it("is a no-op when no meta rows exist", () => {
    const entries = [makeEntry({ name: "a", path: tempFile("a") })];
    verifyChecksums(entries, new Map(), false);
  });

  it("passes when file content matches recorded checksum", () => {
    const path = tempFile("content-A");
    const entries = [makeEntry({ name: "a", path })];
    const meta = new Map([
      [
        "a",
        {
          name: "a",
          checksum: sha256File(path),
          description: null,
          durationMs: 0,
          writes: 0,
          rowsAffected: 0,
          appliedAt: "",
        },
      ],
    ]);
    verifyChecksums(entries, meta, false);
  });

  it("throws MigrationChecksumError when content differs", () => {
    const path = tempFile("original");
    const entries = [makeEntry({ name: "a", path })];
    const meta = new Map([
      [
        "a",
        {
          name: "a",
          checksum: "f".repeat(64), // arbitrary different hash
          description: null,
          durationMs: 0,
          writes: 0,
          rowsAffected: 0,
          appliedAt: "",
        },
      ],
    ]);
    let thrown: unknown;
    try {
      verifyChecksums(entries, meta, false);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(MigrationChecksumError);
    expect((thrown as MigrationChecksumError).drifted).toHaveLength(1);
    expect((thrown as MigrationChecksumError).drifted[0]!.name).toBe("a");
  });

  it("skips entries without a path (programmatic registration)", () => {
    const entries = [makeEntry({ name: "a", path: null })];
    const meta = new Map([
      [
        "a",
        {
          name: "a",
          checksum: "f".repeat(64),
          description: null,
          durationMs: 0,
          writes: 0,
          rowsAffected: 0,
          appliedAt: "",
        },
      ],
    ]);
    verifyChecksums(entries, meta, false); // would throw if we didn't skip
  });

  it("skips entries whose meta has no checksum (baselined)", () => {
    const path = tempFile("whatever");
    const entries = [makeEntry({ name: "a", path })];
    const meta = new Map([
      [
        "a",
        {
          name: "a",
          checksum: "", // baselined without source, no checksum recorded
          description: null,
          durationMs: 0,
          writes: 0,
          rowsAffected: 0,
          appliedAt: "",
        },
      ],
    ]);
    verifyChecksums(entries, meta, false);
  });

  it("bypasses verification entirely when allowDrift is true", () => {
    const path = tempFile("original");
    const entries = [makeEntry({ name: "a", path })];
    const meta = new Map([
      [
        "a",
        {
          name: "a",
          checksum: "f".repeat(64),
          description: null,
          durationMs: 0,
          writes: 0,
          rowsAffected: 0,
          appliedAt: "",
        },
      ],
    ]);
    verifyChecksums(entries, meta, true);
  });

  it("reports multiple drifted migrations in one error", () => {
    const pA = tempFile("a");
    const pB = tempFile("b");
    const entries = [
      makeEntry({ name: "m_a", path: pA }),
      makeEntry({ name: "m_b", path: pB }),
    ];
    const meta = new Map([
      [
        "m_a",
        {
          name: "m_a",
          checksum: "f".repeat(64),
          description: null,
          durationMs: 0,
          writes: 0,
          rowsAffected: 0,
          appliedAt: "",
        },
      ],
      [
        "m_b",
        {
          name: "m_b",
          checksum: "e".repeat(64),
          description: null,
          durationMs: 0,
          writes: 0,
          rowsAffected: 0,
          appliedAt: "",
        },
      ],
    ]);
    try {
      verifyChecksums(entries, meta, false);
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(MigrationChecksumError);
      expect((err as MigrationChecksumError).drifted.map((d) => d.name)).toEqual(
        ["m_a", "m_b"],
      );
    }
  });
});

describe("effect counting", () => {
  it("classifies statements correctly", () => {
    expect(classifyStatement("SELECT 1")).toBe("read");
    expect(classifyStatement("  select * from t")).toBe("read");
    expect(classifyStatement("WITH cte AS (SELECT 1) SELECT * FROM cte")).toBe(
      "read",
    );
    expect(classifyStatement("EXPLAIN SELECT 1")).toBe("read");

    expect(classifyStatement("UPDATE t SET x=1")).toBe("write");
    expect(classifyStatement("DELETE FROM t WHERE 1=1")).toBe("write");
    expect(classifyStatement("INSERT INTO t VALUES (1)")).toBe("write");
    expect(classifyStatement("ALTER TABLE t ADD COLUMN x int")).toBe("write");
    expect(classifyStatement("CREATE INDEX i ON t(x)")).toBe("write");
    expect(classifyStatement("DROP TABLE t")).toBe("write");
    expect(classifyStatement("TRUNCATE t")).toBe("write");

    expect(classifyStatement("BEGIN")).toBe("noise");
    expect(classifyStatement("COMMIT")).toBe("noise");
    expect(classifyStatement("ROLLBACK")).toBe("noise");
    expect(classifyStatement("SET search_path TO public")).toBe("noise");
    expect(classifyStatement("SAVEPOINT sp1")).toBe("noise");
  });

  it("counts rows only when Postgres says how many", () => {
    expect(rowCountOf({ rowCount: 5 })).toBe(5);
    expect(rowCountOf({ rowCount: null })).toBeNull();
    expect(rowCountOf([{ id: 1 }])).toBeNull();
    expect(rowCountOf(null)).toBeNull();
  });
});
