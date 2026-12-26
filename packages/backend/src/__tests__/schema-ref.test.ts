import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { Model, type Ref, type Text } from "@parcae/model";

import { attachSchemas } from "../schema/generate";
import { SchemaResolver } from "../schema/resolver";

class RefUser extends Model {
  static override type = "ref-user" as const;
  name = "";
}

type RefUserAlias = Ref<RefUser>;
type MaybeRefUserAlias = Ref<RefUser> | null;
type ModelRef<T extends Model> = Ref<T>;
type ChainedModelRef<T extends Model> = ModelRef<T>;

class RefDateRecord extends Model {
  static override type = "ref-date-record" as const;
  value = "";
}

class RefPost extends Model {
  static override type = "ref-post" as const;
  user!: Ref<RefUser>;
  editor: Ref<RefUser> | null = null;
  reviewer!: RefUserAlias;
  approver: MaybeRefUserAlias = null;
  owner!: ModelRef<RefUser>;
  chained!: ChainedModelRef<RefUser>;
  dated!: Ref<RefDateRecord>;
}

class JsonPost extends Model {
  static override type = "json-post" as const;
  payload: { id: string; name?: string } | string | { value: string } = { value: "" };
}

type Slug = string & { readonly __slug: true };

class PlainPost extends Model {
  static override type = "plain-post" as const;
  startsAt: Date | null = null;
  days: Date[] = [];
  range: { startDate: string } = { startDate: "" };
  part: { kind: "Text" } = { kind: "Text" };
  body: Text | null = null;
  slug!: Slug;
  mood: "calm" | (string & {}) = "calm";
}

class LegacyPost extends Model {
  static override type = "legacy-post" as const;
  user!: RefUser;
}

class InvalidRefPost extends Model {
  static override type = "invalid-ref-post" as const;
  owner!: Ref<Model>;
}

namespace Other {
  export type Ref<T> = { value: T };
}

class StructuralRefPost extends Model {
  static override type = "structural-ref-post" as const;
  payload: Other.Ref<string> = { value: "" };
}

class ComputedFile extends Model {
  static override type = "computed-file" as const;
  meta = { seconds: 0 };

  get seconds(): number {
    return this.meta.seconds;
  }

  set duration(value: number) {
    this.meta.seconds = value;
  }
}

describe("SchemaResolver", () => {
  it("persists stored fields without getter or setter accessors", () => {
    const schemas = new SchemaResolver().resolveFromFiles(
      [ComputedFile],
      [fileURLToPath(import.meta.url)],
    );

    expect(schemas.get(ComputedFile.type)).toEqual({ meta: "json" });
  });

  it("stores raw-or-expanded refs as reference columns", () => {
    const resolver = new SchemaResolver();
    const schemas = resolver.resolveFromFiles(
      [RefUser, RefDateRecord, RefPost, JsonPost, StructuralRefPost],
      [fileURLToPath(import.meta.url)],
    );
    attachSchemas(Object.fromEntries(schemas), [
      RefUser,
      RefDateRecord,
      RefPost,
      JsonPost,
      StructuralRefPost,
    ]);

    const schema = schemas.get(RefPost.type);
    expect(schema?.user).toEqual({ kind: "ref", target: RefUser });
    expect(schema?.editor).toEqual({ kind: "ref", target: RefUser });
    expect(schema?.reviewer).toEqual({ kind: "ref", target: RefUser });
    expect(schema?.approver).toEqual({ kind: "ref", target: RefUser });
    expect(schema?.owner).toEqual({ kind: "ref", target: RefUser });
    expect(schema?.chained).toEqual({ kind: "ref", target: RefUser });
    expect(schema?.dated).toEqual({ kind: "ref", target: RefDateRecord });
    expect(schemas.get(JsonPost.type)?.payload).toBe("json");
    expect(schemas.get(StructuralRefPost.type)?.payload).toBe("json");
  });

  it("rejects bare Model reference declarations", () => {
    const resolver = new SchemaResolver();
    expect(() =>
      resolver.resolveFromFiles(
        [RefUser, LegacyPost],
        [fileURLToPath(import.meta.url)],
      ),
    ).toThrow('must be declared with Ref<T>');
  });

  it("rejects non-concrete Ref targets", () => {
    const resolver = new SchemaResolver();
    expect(() =>
      resolver.resolveFromFiles(
        [InvalidRefPost],
        [fileURLToPath(import.meta.url)],
      ),
    ).toThrow('must be one concrete Model subclass');
  });

  it("reads a type by what it is, not by the words in it", () => {
    const schema = new SchemaResolver()
      .resolveFromFiles([PlainPost], [fileURLToPath(import.meta.url)])
      .get("plain-post");
    expect(schema).toEqual({
      startsAt: "datetime",
      days: "json",
      range: "json",
      part: "json",
      body: "text",
      slug: "string",
      mood: "string",
    });
  });
});
