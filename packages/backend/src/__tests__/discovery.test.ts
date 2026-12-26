import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importModules, moduleFiles } from "../discovery";

describe("app folders", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "parcae-discovery-"));
  });
  afterEach(() => rmSync(dir, { recursive: true }));

  it("finds modules and leaves out private, declared and hidden files", () => {
    mkdirSync(join(dir, "nested"));
    for (const file of ["b.ts", "a.js", "_help.ts", ".x.ts", "c.d.ts", "d.md", "nested/e.ts"]) {
      writeFileSync(join(dir, file), "");
    }
    expect(moduleFiles(dir)).toEqual([join(dir, "a.js"), join(dir, "b.ts")]);
    expect(moduleFiles(dir, true)).toContain(join(dir, "nested/e.ts"));
    expect(moduleFiles(join(dir, "missing"))).toEqual([]);
  });

  it("stops at a file that cannot be imported, and names it", async () => {
    const file = join(dir, "broken.js");
    writeFileSync(file, `throw new Error("no key");`);
    await expect(importModules(dir)).rejects.toThrow(`Cannot import ${file}: no key`);
  });
});
