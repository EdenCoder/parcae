/**
 * @parcae/model
 *
 * The Parcae Model system — typed ORM base class with adapter pattern.
 * Class properties ARE the schema. Direct property access. Full type safety.
 */

export {
  dateSafeClone,
  flushChangeEmits,
  generateId,
  heldInOrder,
  holdings,
  Model,
  rowVersion,
  serializeLazyQueryArgs,
  SYM_EXPANDED_REF,
  SYM_SERVER_MERGE,
  SYM_SERVER_PATCH,
  SYM_VERSION,
} from "./Model";
export type {
  ModelOperationSource,
  ModelOperationsEvent,
  ExpandedRef,
  Ref,
  WithRefs,
} from "./Model";

export {
  ops,
  patched,
  diff,
  same,
  firstMissingParent,
  isArrayIndexSegment,
  encodePointerSegment,
  pointerSegments,
} from "./patch";
export type { OpBuilder } from "./patch";

/**
 * Branded type for unlimited TEXT columns (vs string which is VARCHAR 2048).
 * Use `content: Text = ""` on a Model property to get a TEXT column in Postgres.
 * At runtime it's just a string — the brand is erased.
 */
export type Text = string & { readonly __brand: "Text" };

export {
  NOT_RUN,
  FrontendAdapter,
  isNotFoundError,
  REQUEST_TIMEOUT_MS,
  IDEMPOTENCY_TTL_MS,
} from "./adapters/client";
export type {
  Transport,
  WireRequest,
  TransportError,
  RequestOptions,
} from "./adapters/client";

export {
  CHAINABLE_METHODS,
  extractExpandFields,
  orderEmissionDisabled,
  stripExpandSteps,
} from "./adapters/types";
export type {
  ModelAdapter,
  ModelClass,
  DerivedField,
  ModelConstructor,
  QueryChain,
  QueryStep,
  SchemaDefinition,
  ColumnType,
  ScopeContext,
  PatchOp,
} from "./adapters/types";

export {
  SESSION_BOUNDARY_ERRORS,
  isSessionBoundaryError,
} from "./session-boundary";
