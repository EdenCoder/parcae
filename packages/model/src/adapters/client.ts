/** Models over a transport: each read and write is one request to the backend's auto-CRUD routes. */

import pluralize from "pluralize";
import {
  CHAINABLE_METHODS,
  serializeQueryArgs,
  type ModelAdapter,
  type ModelConstructor,
  type PatchOp,
  type QueryChain,
  type QueryStep,
} from "./types";
import type { Model, WithRefs } from "../Model";

// ─── Transport Interface ─────────────────────────────────────────────────────

/** Per-request options that callers can pass to any RPC method. */
export interface RequestOptions {
  /** Override the default RPC timeout (in milliseconds). */
  timeout?: number;
  /** The server answers every repeat of this key within IDEMPOTENCY_TTL_MS of its first arrival with its first answer. */
  idempotencyKey?: string;
}

/** How long a call may run before its caller gives up; the server's claim on a write's key lasts as long. */
export const REQUEST_TIMEOUT_MS = 120_000;
/** How long the server keeps a write's answer under its key. A client stops resending a write first sent longer ago. */
export const IDEMPOTENCY_TTL_MS = 86_400_000;
/** The `code` of an answer that says the call did not run: try again. */
export const NOT_RUN = "NOT_RUN";

/** A model write as it goes over the wire: the one shape save, patch, remove and kept changes send. */
export interface WireRequest {
  method : "POST" | "PUT" | "PATCH" | "DELETE";
  /** The adapter's path, without the version: `/projects/<id>`. */
  path   : string;
  body   : Record<string, unknown>;
}

/** What carries the requests, such as the SDK's `SocketTransport`. */
export interface Transport {
  get(path: string, data?: any, options?: RequestOptions): Promise<any>;
  post(path: string, data?: any, options?: RequestOptions): Promise<any>;
  put(path: string, data?: any, options?: RequestOptions): Promise<any>;
  patch(path: string, data?: any, options?: RequestOptions): Promise<any>;
  delete(path: string, data?: any, options?: RequestOptions): Promise<any>;

  /** Hear an event of the server. Returns the unsubscribe function. */
  subscribe?(event: string, handler: (...args: any[]) => void): () => void;
  unsubscribe?(event: string, handler?: (...args: any[]) => void): void;
  /** Send an event, with no answer. */
  send?(event: string, ...args: any[]): void;

  readonly isConnected?: boolean;
  on?(event: string, handler: (...args: any[]) => void): void;
  off?(event: string, handler?: (...args: any[]) => void): void;
  disconnect?(): void;
  reconnect?(): Promise<void>;
}

/** Transport errors may identify a missing resource without hiding other failures. */
export interface TransportError extends Error {
  status?: number;
  code?: string;
}

export function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // boundary: transport implementations attach their protocol status/code.
  const transportError = error as TransportError;
  return transportError.status === 404 || transportError.code === "NOT_FOUND";
}

/** The row that a write answers with; the model keeps the server's word over its own. */
function rowOf(answer: any): Record<string, any> {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) {
    throw new Error("Model write returned no authoritative row");
  }
  return answer;
}

/** A number that a count or a sum answers with. */
function totalOf(answer: any): number {
  const total = Number(answer?.total ?? NaN);
  if (!Number.isFinite(total)) throw new Error("Model query returned no total");
  return total;
}

// ─── FrontendAdapter ─────────────────────────────────────────────────────────

export class FrontendAdapter implements ModelAdapter {
  public transport: Transport;
  /** Whether a chain's `find()` subscribes when it doesn't say: `ClientConfig.subscribe`. */
  private readonly subscribes: boolean;

  constructor(transport: Transport, options: { subscribe?: boolean } = {}) {
    this.transport = transport;
    this.subscribes = options.subscribe ?? true;
  }

  // ── writes ───────────────────────────────────────────────────────────

  /** Sends the whole row: a new one as POST, any other as PUT. `patch` sends single fields. */
  async save(model: any, data: Record<string, any>): Promise<Record<string, any>> {
    return rowOf(await this.send(this.request(model, "save", data)));
  }

  async patch(model: any, ops: PatchOp[]): Promise<Record<string, any>> {
    return rowOf(await this.send(this.request(model, "patch", ops)));
  }

  async remove(model: any): Promise<void> {
    await this.send(this.request(model, "remove"));
  }

  // ── reads ────────────────────────────────────────────────────────────

  async findById<T extends Model>(
    modelClass: ModelConstructor<T>,
    id: string,
  ): Promise<WithRefs<T> | null> {
    const path = this.resolvePath(modelClass);
    try {
      const data = await this.transport.get(`${path}/${id}`);
      if (!data) return null;
      return (modelClass as any).hydrate(this, data) as WithRefs<T>;
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  query<T extends Model>(modelClass: ModelConstructor<T>): QueryChain<WithRefs<T>> {
    return this._buildQuery(modelClass, []);
  }

  private _buildQuery<T extends Model>(
    modelClass: ModelConstructor<T>,
    steps: QueryStep[],
    options: { forceRefresh?: boolean; subscribe?: boolean } = {},
  ): QueryChain<WithRefs<T>> {
    const chain: any = {};

    for (const method of CHAINABLE_METHODS) {
      chain[method] = (...args: any[]) => {
        return this._buildQuery(
          modelClass,
          [
            ...steps,
            { method, args: serializeQueryArgs(args) },
          ],
          options,
        );
      };
    }

    chain.find = async (): Promise<WithRefs<T>[]> => {
      const path = this.resolvePath(modelClass);
      const requestData: Record<string, any> = { __query: steps };
      if (options.forceRefresh) requestData.__forceRefresh = true;
      if ((options.subscribe ?? this.subscribes) === false) requestData.__subscribe = false;
      const result = await this.transport.get(path, requestData);
      const items = result?.[pluralize(modelClass.type)];
      if (!Array.isArray(items)) throw new Error(`GET ${path} returned no ${pluralize(modelClass.type)}`);
      const models = items.map((row: any) =>
        (modelClass as any).hydrate(this, row),
      );
      if (result?.__queryHash) {
        Object.defineProperty(models, "__queryHash", {
          value: result.__queryHash,
          enumerable: false,
        });
      }
      if (typeof result?.totalCount === "number") {
        Object.defineProperty(models, "__totalCount", {
          value: result.totalCount,
          enumerable: false,
        });
      }
      return models;
    };

    chain.first = async (): Promise<WithRefs<T> | null> => {
      const all = await chain.find();
      return all[0] ?? null;
    };

    chain.count = async (): Promise<number> => {
      const path = this.resolvePath(modelClass);
      const result = await this.transport.get(path, {
        __query: steps,
        __count: true,
      });
      return totalOf(result);
    };

    chain.sum = async (column: string): Promise<number> => {
      const path = this.resolvePath(modelClass);
      const result = await this.transport.get(path, {
        __query: steps,
        __sum: column,
      });
      return totalOf(result);
    };

    chain.update = async (): Promise<number> => {
      throw new Error(
        "bulk update is server-only — there is no auto-CRUD bulk route. " +
          "Load the models and save them individually, or move the " +
          "operation behind a server endpoint.",
      );
    };

    chain.withForceRefresh = (): QueryChain<WithRefs<T>> => {
      return this._buildQuery(modelClass, steps, {
        ...options,
        forceRefresh: true,
      });
    };

    chain.withSubscribe = (subscribe: boolean): QueryChain<WithRefs<T>> => {
      return this._buildQuery(modelClass, steps, {
        ...options,
        subscribe,
      });
    };

    chain.__steps = steps;
    chain.__modelType = modelClass.type;
    chain.__modelClass = modelClass;
    chain.__adapter = this;

    if (options.subscribe !== undefined) chain.__subscribe = options.subscribe;
    return chain as QueryChain<WithRefs<T>>;
  }

  // ── the wire ─────────────────────────────────────────────────────────

  /** The request a write of `model` sends: a save carries its row, a patch its ops. */
  request(model: Model, kind: "save", data: Record<string, unknown>): WireRequest;
  request(model: Model, kind: "patch", ops: PatchOp[]): WireRequest;
  request(model: Model, kind: "remove"): WireRequest;
  request(model: Model, kind: "save" | "patch" | "remove", payload?: unknown): WireRequest {
    const path = this.resolvePath(model.constructor as ModelConstructor);
    const one = `${path}/${model.id}`;
    if (kind === "patch") return { method: "PATCH", path: one, body: { ops: payload } };
    if (kind === "remove") return { method: "DELETE", path: one, body: {} };
    const body = payload as Record<string, unknown>;
    return model.__isNew ? { method: "POST", path, body } : { method: "PUT", path: one, body };
  }

  /** Sends a write's request; kept changes go with their idempotency key. */
  send({ method, path, body }: WireRequest, options?: RequestOptions): Promise<any> {
    const verb = method.toLowerCase() as "post" | "put" | "patch" | "delete";
    return this.transport[verb](path, body, options);
  }

  // ── helpers ──────────────────────────────────────────────────────────

  /** The model's collection path, without the version: `/projects`. */
  private resolvePath({ path, type }: ModelConstructor): string {
    if (!path && !type) throw new Error("Model has no path or type");
    return path?.replace(/^\/v\d+/, "") ?? `/${pluralize(type)}`;
  }
}
