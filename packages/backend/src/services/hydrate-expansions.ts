/**
 * hydrate-expansions — inline ref rows into wire payloads.
 *
 * `.expand("file")` on the client records a `QueryStep` that is peeled off
 * `__query` before the SQL steps replay. After the read, each row's `file`
 * becomes the linked row, and its raw id stays beside it as `$file`:
 *
 *     // before
 *     { id: "pa_abc", file: "f_xyz", ... }
 *
 *     // after `.expand("file")`
 *     { id: "pa_abc", file: { type: "file", id: "f_xyz", url: "...", ... },
 *       $file: "f_xyz", ... }
 *
 * `.expand("file.url")` trims the linked row to `{ id, type, updatedAt, url }`.
 * A bare `"file"` beside `"file.url"` takes the whole row. A spec that names
 * no ref, or no column of its target, is a `ClientError`.
 *
 * A change to any column of a linked row wakes every subscriber that expanded
 * its ref, whichever fields it projected.
 */

import type { ModelConstructor } from "@parcae/model";
import { ClientError } from "../helpers";
import type { RefLoader } from "./ref-loader";
import { projectSelection, WHOLE, type Selection } from "./derived-fields";

// ─── Spec parsing ────────────────────────────────────────────────────────────

/** The fields to take from each ref's row, by the ref's name; null takes the whole row. */
export type ExpandSpec = Map<string, Set<string> | null>;

/** Reads `"file"`, `"file.url"`, and several of them in one string, parted by commas. */
export function parseExpandSpecs(specs: readonly string[]): ExpandSpec {
  const out: ExpandSpec = new Map();
  for (const spec of specs.flatMap((each) => each.split(",")).map((each) => each.trim())) {
    if (!spec) continue;
    const [refField, column, ...deeper] = spec.split(".").map((part) => part.trim());
    if (!refField || column === "") throw new ClientError(`Invalid expand spec "${spec}"`);
    if (deeper.length > 0) {
      throw new ClientError(`Nested expand not supported: "${spec}". Use one hop only.`);
    }
    if (column === undefined) out.set(refField, null);
    else if (out.get(refField) !== null) out.set(refField, (out.get(refField) ?? new Set()).add(column));
  }
  return out;
}

// ─── Validation ──────────────────────────────────────────────────────────────

/** One ref to embed: its field, the model it points at, and the fields to take; null takes the whole row. */
export interface ResolvedExpand {
  refField: string;
  targetType: string;
  projection: ReadonlySet<string> | null;
}

/** Checks every spec against the model's schema, and names the model each ref points at. */
export function validateExpandSpecs(
  specs: ExpandSpec,
  modelClass: ModelConstructor,
  models: ReadonlyMap<string, ModelConstructor>,
): ResolvedExpand[] {
  return [...specs].map(([refField, projection]) => {
    const column = modelClass.__schema?.[refField];
    if (typeof column !== "object" || column.kind !== "ref") {
      throw new ClientError(`Cannot expand "${refField}": not a ref field on ${modelClass.type}`);
    }
    const targetType = column.target.type;
    const targetClass = models.get(targetType) ?? column.target;
    const columns = targetClass.__schema;
    for (const field of (columns && projection) ?? []) {
      if (!["id", "type", "createdAt", "updatedAt"].includes(field) && !(field in columns!)) {
        throw new ClientError(
          `Cannot expand "${refField}.${field}": "${field}" is not a column on ${targetType}`,
        );
      }
    }
    return { refField, targetType, projection };
  });
}

// ─── Wire rows ───────────────────────────────────────────────────────────────

/** A row as `sanitize()` made it, for the wire. */
type WireRow = Record<string, any>;

/** The raw id of a row's ref, whether its field still holds the id or already the linked row. */
export function getWireRefId(row: WireRow, refField: string): string | null {
  for (const value of [row[`$${refField}`], row[refField], row[refField]?.id]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/** Sanitize one model, stamp raw companions for every visible ref field, and keep what its read selected. */
export async function projectForWire(
  item: unknown,
  user: { id: string } | null | undefined,
  selection: Selection = WHOLE,
): Promise<WireRow> {
  // boundary: query rows are Model instances, with plain test doubles allowed.
  const model = item as {
    sanitize?: (user?: { id: string }) => Record<string, any> | Promise<Record<string, any>>;
    __data?: Record<string, any>;
    constructor?: ModelConstructor;
  };
  const row: WireRow =
    typeof model?.sanitize === "function"
      ? await model.sanitize(user ?? undefined)
      : (model?.__data ?? (item as WireRow));
  for (const [field, column] of Object.entries(model?.constructor?.__schema ?? {})) {
    if (typeof column !== "object" || column.kind !== "ref") continue;
    if (!Object.prototype.hasOwnProperty.call(row, field)) continue;
    row[`$${field}`] = getWireRefId(row, field);
  }
  projectSelection(row, selection);
  return row;
}

/** A linked row's `projection`, always with its `updatedAt`, which moves the parent's `rowVersion`. */
function projectFields(linked: WireRow, projection: ReadonlySet<string>): WireRow {
  const kept = ["id", "type", "updatedAt", ...projection];
  return Object.fromEntries(kept.filter((field) => field in linked).map((field) => [field, linked[field]]));
}

/**
 * Embeds each ref's row in `items`, in place, as `user` may see it. Every id
 * asked for in one turn joins one query per type in `loader`.
 */
export async function hydrateExpansions(
  items: readonly WireRow[],
  resolved: readonly ResolvedExpand[],
  loader: RefLoader,
  user: { id: string } | null | undefined,
): Promise<void> {
  await Promise.all(
    items.flatMap((row) =>
      resolved.map(async ({ refField, targetType, projection }) => {
        const id = getWireRefId(row, refField);
        row[`$${refField}`] = id;
        const found = await loader.load(targetType, id);
        const linked = found && (await projectForWire(found, user));
        row[refField] = linked && projection ? projectFields(linked, projection) : linked;
      }),
    ),
  );
}
