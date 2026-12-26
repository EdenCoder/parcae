import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../config";

const DATABASE_URL = "postgres://localhost/test";

describe("parseConfig", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "parcae-config-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true });
    vi.unstubAllEnvs();
  });

  it("reads quotes and comments in .env, and lets the environment win", () => {
    vi.stubEnv("DATABASE_URL", undefined);
    vi.stubEnv("RUN_JOBS", undefined);
    vi.stubEnv("PORT", "4000");
    writeFileSync(join(root, ".env"), `DATABASE_URL="${DATABASE_URL}"\nRUN_JOBS=true # every job\nPORT=5000\n`);

    expect(parseConfig(process.env, root)).toMatchObject({ DATABASE_URL, RUN_JOBS: "true", PORT: 4000 });
  });

  it("refuses a limit that is not a positive whole number", () => {
    const limit = (value: string) => () =>
      parseConfig({ DATABASE_URL, PARCAE_REEVAL_CONCURRENCY: value }, root);
    for (const value of ["0", "-1", "1.5", "many"]) expect(limit(value)).toThrow("PARCAE_REEVAL_CONCURRENCY");
    expect(limit("4")().PARCAE_REEVAL_CONCURRENCY).toBe(4);
  });
});
