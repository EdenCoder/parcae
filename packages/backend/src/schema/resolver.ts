/**
 * A model's columns, from the TypeScript types of its fields:
 *
 *   string           → VARCHAR, and `Text` → TEXT
 *   number           → DOUBLE PRECISION
 *   boolean          → BOOLEAN
 *   Date             → TIMESTAMP
 *   Ref<Model>       → the id of the other row
 *   everything else  → JSONB
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  Project,
  ClassDeclaration,
  Type,
  SyntaxKind,
  type Node,
  type TypeAliasDeclaration,
  type TypeNode,
  type TypeReferenceNode,
  type UnionTypeNode,
} from "ts-morph";
import type {
  SchemaDefinition,
  ColumnType,
  ModelConstructor,
} from "@parcae/model";

// ─── Properties to skip ──────────────────────────────────────────────────────

const BUILTIN_PROPERTIES = new Set(["id", "type", "createdAt", "updatedAt"]);

const SKIP_PREFIXES = ["__", "___"];
const PACKAGE_NAMES = new Map<string, string | null>();

function packageNameForSource(filePath: string): string | null {
  const cached = PACKAGE_NAMES.get(filePath);
  if (cached !== undefined) return cached;
  let directory = dirname(filePath);
  while (true) {
    const packagePath = join(directory, "package.json");
    if (existsSync(packagePath)) {
      try {
        // boundary: package.json is external JSON with an optional name.
        const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as {
          name?: unknown;
        };
        const name = typeof parsed.name === "string" ? parsed.name : null;
        PACKAGE_NAMES.set(filePath, name);
        return name;
      } catch {
        PACKAGE_NAMES.set(filePath, null);
        return null;
      }
    }
    const parent = dirname(directory);
    if (parent === directory) {
      PACKAGE_NAMES.set(filePath, null);
      return null;
    }
    directory = parent;
  }
}

function isParcaeRef(declarations: readonly Node[]): boolean {
  return declarations.some(
    (declaration) =>
      packageNameForSource(declaration.getSourceFile().getFilePath()) ===
      "@parcae/model",
  );
}

// ─── Type Resolution ─────────────────────────────────────────────────────────

/** The primitive that a value of `type` is. `string & T` is a string: a brand, or an open union's `(string & {})`. */
function primitiveOf(type: Type): "string" | "number" | "boolean" | null {
  const parts = type.isIntersection() ? type.getIntersectionTypes() : [type];
  if (parts.some((part) => part.isString() || part.isStringLiteral())) return "string";
  if (parts.some((part) => part.isNumber() || part.isNumberLiteral())) return "number";
  if (parts.some((part) => part.isBoolean() || part.isBooleanLiteral())) return "boolean";
  return null;
}

/** `Text` of `@parcae/model`: a string with no length limit. */
function isText(type: Type): boolean {
  return type.getAliasSymbol()?.getName() === "Text" || (type.isIntersection() && type.getText().includes('"Text"'));
}

function refTargetFromNode(
  node: TypeNode,
  replacements: ReadonlyMap<string, Type>,
  seen: Set<string>,
): Type | null {
  if (node.getKind() === SyntaxKind.UnionType) {
    let target: Type | null = null;
    for (const member of (node as UnionTypeNode).getTypeNodes()) {
      if (member.getText() === "null" || member.getText() === "undefined") continue;
      const candidate = refTargetFromNode(member, replacements, seen);
      if (!candidate) return null;
      if (target && target.getText() !== candidate.getText()) return null;
      target = candidate;
    }
    return target;
  }
  if (node.getKind() !== SyntaxKind.TypeReference) return null;

  const reference = node as TypeReferenceNode;
  const name = reference.getTypeName().getText().split(".").pop();
  const symbol = reference.getTypeName().getSymbol();
  const alias = symbol?.getAliasedSymbol() ?? symbol;
  if (name === "Ref" && alias && isParcaeRef(alias.getDeclarations())) {
    const argument = reference.getTypeArguments()[0];
    if (!argument) return null;
    return replacements.get(argument.getText()) ?? argument.getType();
  }
  const arguments_ = reference.getTypeArguments().map(
    (argument) => replacements.get(argument.getText()) ?? argument.getType(),
  );
  for (const declaration of alias?.getDeclarations() ?? []) {
    if (declaration.getKind() !== SyntaxKind.TypeAliasDeclaration) continue;
    const key = `${declaration.getSourceFile().getFilePath()}:${declaration.getStart()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const aliasDeclaration = declaration as TypeAliasDeclaration;
    const aliasNode = aliasDeclaration.getTypeNode();
    if (!aliasNode) continue;
    const nestedReplacements = new Map<string, Type>();
    aliasDeclaration.getTypeParameters().forEach((parameter, index) => {
      const argument = arguments_[index];
      if (argument) nestedReplacements.set(parameter.getName(), argument);
    });
    const target = refTargetFromNode(aliasNode, nestedReplacements, seen);
    if (target) return target;
  }
  return refTarget(reference.getType(), seen, arguments_);
}

function refTarget(
  type: Type,
  seen = new Set<string>(),
  providedArguments?: readonly Type[],
): Type | null {
  const alias = type.getAliasSymbol();
  if (alias?.getName() === "Ref" && isParcaeRef(alias.getDeclarations())) {
    return type.getAliasTypeArguments()[0] ?? null;
  }

  if (!alias) return null;
  for (const declaration of alias.getDeclarations()) {
    if (declaration.getKind() !== SyntaxKind.TypeAliasDeclaration) continue;
    const key = `${declaration.getSourceFile().getFilePath()}:${declaration.getStart()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const aliasDeclaration = declaration as TypeAliasDeclaration;
    const node = aliasDeclaration.getTypeNode();
    if (!node) continue;
    const argumentsByName = new Map<string, Type>();
    const arguments_ = providedArguments ?? type.getAliasTypeArguments();
    aliasDeclaration.getTypeParameters().forEach((parameter, index) => {
      const argument = arguments_[index];
      if (argument) argumentsByName.set(parameter.getName(), argument);
    });
    const target = refTargetFromNode(node, argumentsByName, seen);
    if (target) return target;
  }
  return null;
}

function modelReference(type: Type): Extract<ColumnType, { kind: "ref" }> | null {
  const symbol = type.getSymbol() ?? type.getAliasSymbol();
  if (!symbol) return null;
  for (const declaration of symbol.getDeclarations()) {
    if (declaration.getKind() !== SyntaxKind.ClassDeclaration) continue;
    const classDeclaration = declaration as ClassDeclaration;
    if (!extendsModel(classDeclaration)) continue;
    return {
      kind: "ref",
      target: { type: classDeclaration.getName() ?? "" } as any,
    };
  }
  return null;
}

function resolveType(type: Type): ColumnType {
  // `Ref<Model>` is a union of an id, a row and a model; its target says what it is.
  const target = refTarget(type);
  if (target) {
    const reference = modelReference(target);
    if (!reference) {
      throw new Error(`Ref target "${target.getText()}" must be one concrete Model subclass`);
    }
    return reference;
  }

  // Unwrap union with null/undefined: `string | null` → string
  if (type.isUnion()) {
    const nonNullTypes = type
      .getUnionTypes()
      .filter((t) => !t.isNull() && !t.isUndefined());
    if (nonNullTypes.length === 1) {
      return resolveType(nonNullTypes[0]!);
    }
    const modelMember = nonNullTypes.find((member) => modelReference(member));
    if (modelMember) {
      throw new Error(
        `Model value "${modelMember.getText()}" must be declared through Ref<T>`,
      );
    }
    const [primitive, ...others] = new Set(nonNullTypes.map(primitiveOf));
    return primitive && !others.length ? primitive : "json";
  }

  if (isText(type)) return "text";
  const primitive = primitiveOf(type);
  if (primitive) return primitive;
  if (modelReference(type)) {
    throw new Error(`Model reference "${type.getText()}" must be declared with Ref<T>`);
  }
  return type.getSymbol()?.getName() === "Date" ? "datetime" : "json";
}

/**
 * Check if a class declaration extends Model (directly or transitively).
 */
function extendsModel(classDecl: ClassDeclaration): boolean {
  let current: ClassDeclaration | undefined = classDecl;
  while (current) {
    const baseClass = current.getBaseClass();
    if (!baseClass) return false;
    if (baseClass.getName() === "Model") return true;
    current = baseClass;
  }
  return false;
}

// ─── SchemaResolver ──────────────────────────────────────────────────────────

export class SchemaResolver {
  private project: Project;

  constructor(tsConfigFilePath?: string) {
    this.project = new Project({
      tsConfigFilePath,
      skipAddingFilesFromTsConfig: !tsConfigFilePath,
      compilerOptions: {
        strict: false,
        strictPropertyInitialization: false,
        noImplicitAny: false,
        skipLibCheck: true,
      },
    });
  }

  /**
   * Resolve schemas for model classes by reading their source files.
   *
   * @param models - Array of Model constructors (with static type)
   * @param sourceFiles - Paths to .ts files containing the model definitions
   */
  resolveFromFiles(
    models: ModelConstructor[],
    sourceFiles: string[],
  ): Map<string, SchemaDefinition> {
    // Add source files to the project
    for (const filePath of sourceFiles) {
      this.project.addSourceFileAtPath(filePath);
    }

    const schemas = new Map<string, SchemaDefinition>();
    const modelsByName = new Map(models.map((m) => [m.name, m]));

    // Find all class declarations that extend Model
    for (const sourceFile of this.project.getSourceFiles()) {
      for (const classDecl of sourceFile.getClasses()) {
        if (!extendsModel(classDecl)) continue;

        const className = classDecl.getName();
        if (!className) continue;

        const modelClass = modelsByName.get(className);
        if (!modelClass) continue;

        schemas.set(modelClass.type, this.resolveClass(classDecl));
      }
    }

    return schemas;
  }

  /**
   * Resolve a single class's instance properties into a SchemaDefinition.
   */
  private resolveClass(classDecl: ClassDeclaration): SchemaDefinition {
    const schema: SchemaDefinition = {};

    for (const prop of classDecl.getInstanceProperties()) {
      const name = prop.getName();

      // Skip builtins
      if (BUILTIN_PROPERTIES.has(name)) continue;

      // Skip private/internal
      if (SKIP_PREFIXES.some((p) => name.startsWith(p))) continue;

      // Accessors derive or mutate stored fields; they are not columns.
      if (
        prop.isKind(SyntaxKind.GetAccessor) ||
        prop.isKind(SyntaxKind.SetAccessor)
      )
        continue;

      // Skip ambient (`declare`) properties — they describe values
      // installed at runtime (e.g. the `$field` raw-id companion of a
      // ref accessor), not persisted state. Treating one as a column
      // creates a real DB column whose NULL then clobbers the runtime
      // accessor on every hydrate.
      if (
        prop.isKind(SyntaxKind.PropertyDeclaration) &&
        prop.hasDeclareKeyword()
      )
        continue;

      // Same reasoning for `$`-prefixed names regardless of modifier:
      // the `$` namespace is reserved for parcae's runtime accessors
      // and must never round-trip into the schema.
      if (name.startsWith("$")) continue;

      // Get the declared type
      const type = prop.getType();
      try {
        schema[name] = resolveType(type);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${classDecl.getName() ?? "Model"}.${name}: ${message}`);
      }
    }

    return schema;
  }
}
