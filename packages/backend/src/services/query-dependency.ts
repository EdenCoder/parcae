/** What a changed row can do to a query's result, read from the query itself. */

import type { QueryChain, QueryStep, SchemaDefinition } from "@parcae/model";

type Row = Record<string, unknown>;

/** A query's own steps on one stored row. */
interface Filter {
  /** False only when the steps reject the row. */
  admits: (row: Row) => boolean;
  /** The columns `admits` reads. */
  fields: readonly string[];
  /** The field values that can admit a row, as `leadPart`s; `ANY_ROW` when no single field decides. */
  leads: readonly string[];
}

export interface QueryDependency {
  limit: number | null;
  hasOffset: boolean;
  /** The order reads something a row on the wire does not show whole. */
  hasOpaqueOrder: boolean;
  /** The order ends in `id`, so no two rows share a place. */
  hasStableOrder: boolean;
  orderFields: ReadonlySet<string>;
  filter: Filter;
}

export const ANY_ROW = "";
export const leadPart = (field: string, value: unknown): string => `${field}=${value}`;

const ORDER_TERM =
  /^(?:(?:"[^"]+"|[a-zA-Z_]\w*)\.)?(?:"([^"]+)"|([a-zA-Z_]\w*))(?:\s+(?:asc|desc))?(?:\s+nulls\s+(?:first|last))?$/i;

export function dependencyOf(
  query: QueryChain<any>,
  steps: readonly QueryStep[],
  sql: string,
): QueryDependency {
  // boundary: Knex keeps the limit and offset it applies on the builder and has no public reader.
  const { limit, offset } = query.exec()._single ?? {};
  const schema: SchemaDefinition = query.__modelClass?.__schema ?? {};
  const privateFields: readonly string[] = query.__modelClass?.privateFields ?? [];
  const orderFields = new Set(
    steps
      .filter(({ method, args }) => method === "orderBy" && typeof args[0] === "string")
      .map(({ args }) => args[0] as string),
  );
  const clause = sql.match(/\border\s+by\s+(.+?)(?:\s+limit\b|\s+offset\b|$)/i)?.[1];
  const terms = new Set(
    clause?.split(",").map((term) => {
      const [, quoted, bare] = term.trim().match(ORDER_TERM) ?? [];
      return quoted ?? bare;
    }),
  );
  // A read leaves out private values, and can leave out parts of a JSON one.
  const hidden = (field: string) => schema[field] === "json" || privateFields.includes(field);
  const matches =
    terms.size === orderFields.size && [...terms].every((term) => term && orderFields.has(term));
  const hasOpaqueOrder =
    [...orderFields].some(hidden) || (Boolean(clause) && !(matches && terms.has("id")));
  return {
    limit: typeof limit === "number" ? limit : null,
    hasOffset: Number(offset) > 0,
    hasOpaqueOrder,
    hasStableOrder: Boolean(clause) && !hasOpaqueOrder,
    orderFields,
    filter: filterOf(steps, schema, privateFields),
  };
}

const isPlain = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number";

/**
 * A client's steps reach SQL as one AND group beside the scope, so an equality, list or null step
 * that rejects a row rejects it for the query; an `orWhere` can admit what the others reject. SQL
 * decides the rest: steps that are not read here, private and JSON fields, and values of a type
 * that the column does not hold.
 */
function filterOf(
  steps: readonly QueryStep[],
  schema: SchemaDefinition,
  privateFields: readonly string[],
): Filter {
  const tests: Array<(row: Row) => boolean> = [];
  const fields = new Set<string>();
  let leads: string[] | null = null;

  const readable = (name: unknown): name is string =>
    typeof name === "string" &&
    name !== "" &&
    !name.includes(".") &&
    schema[name] !== "json" &&
    !privateFields.includes(name);
  /** The type whose values read back exactly as SQL compares them. */
  const exactType = (name: string): string | null => {
    const type = name === "id" ? "string" : schema[name];
    if (type === "string" || type === "number") return type;
    return typeof type === "object" && type.kind === "ref" ? "string" : null;
  };
  const oneOf = (name: unknown, values: readonly unknown[]) => {
    if (!readable(name) || !values.every(isPlain)) return;
    fields.add(name);
    tests.push((row) => {
      const found = row[name];
      if (!isPlain(found)) return found !== null;
      return values.some((value) => typeof value !== typeof found || value === found);
    });
    if (values.every((value) => typeof value === exactType(name))) {
      leads ??= values.map((value) => leadPart(name, value));
    }
  };
  const isNull = (name: unknown, wanted: boolean) => {
    if (!readable(name)) return;
    fields.add(name);
    tests.push((row) => row[name] === undefined || (row[name] === null) === wanted);
  };
  const equals = (name: unknown, value: unknown) =>
    value === null ? isNull(name, true) : oneOf(name, [value]);

  for (const { method, args } of steps) {
    const [name, ...rest] = args;
    if (method.startsWith("orWhere")) return { admits: () => true, fields: [], leads: [ANY_ROW] };
    if (method === "whereNull") isNull(name, true);
    else if (method === "whereNotNull") isNull(name, false);
    else if (method === "whereIn" && Array.isArray(rest[0])) oneOf(name, rest[0]);
    else if (method === "where" || method === "andWhere") {
      if (name && typeof name === "object") {
        if (!("__nested" in name)) for (const [field, value] of Object.entries(name)) equals(field, value);
      } else if (rest.length === 1) equals(name, rest[0]);
      else if (rest.length === 2 && rest[0] === "=") equals(name, rest[1]);
    }
  }
  return {
    admits: (row) => tests.every((test) => test(row)),
    fields: [...fields],
    leads: leads ?? [ANY_ROW],
  };
}
