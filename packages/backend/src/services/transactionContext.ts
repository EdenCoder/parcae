/**
 * The transaction that work runs in, and what waits for its end. A nested `withTransaction` joins
 * the outermost one, so a rollback there drops every inner write.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { log } from "../logger";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface TransactionFrame {
  /** Knex transaction handle (`db.transaction()` provides it). */
  trx: any;
  /** Closed frames may remain visible to detached ALS work but are unusable. */
  state: "active" | "closed";
  /** Side effects that may run only after Knex confirms commit. */
  afterCommit: Array<() => Promise<void> | void>;
  /** Compensations that run if the outermost transaction fails. */
  afterRollback: Array<() => Promise<void> | void>;
}

// ─── Storage ─────────────────────────────────────────────────────────────────

const storage = new AsyncLocalStorage<TransactionFrame>();

// ─── Transaction prelude ─────────────────────────────────────────────────────

/**
 * Runs first in each outermost transaction. An app sets what its database code needs here, such as
 * an actor for audit triggers or a tenant for row-level security.
 */
export type TransactionPrelude = (trx: any) => Promise<void> | void;

let transactionPrelude: TransactionPrelude | null = null;

/** Register (or clear, with `null`) the transaction prelude. */
export function setTransactionPrelude(fn: TransactionPrelude | null): void {
  transactionPrelude = fn;
}

/** Get the active transaction frame, if any. */
export function getActiveTransactionFrame(): TransactionFrame | null {
  const frame = storage.getStore();
  return frame?.state === "active" ? frame : null;
}

/** Get the active Knex transaction handle, if any. */
export function activeTransactionHandle(): any | null {
  return getActiveTransactionFrame()?.trx ?? null;
}

/** Queue a side effect until commit. Returns false outside a transaction. */
export function runAfterCommitIfActive(
  callback: () => Promise<void> | void,
): boolean {
  const frame = getActiveTransactionFrame();
  if (!frame) return false;
  frame.afterCommit.push(callback);
  return true;
}

/** Queue a compensation for outermost rollback. Returns false outside a transaction. */
export function runAfterRollbackIfActive(
  callback: () => Promise<void> | void,
): boolean {
  const frame = getActiveTransactionFrame();
  if (!frame) return false;
  frame.afterRollback.push(callback);
  return true;
}

// ─── withTransaction(...) ────────────────────────────────────────────────────

export interface WithTransactionDeps {
  /** Knex instance to open the transaction on. Pass `adapter.write`. */
  knex: any;
  /** `fn` runs one statement, atomic by itself: only a prelude needs a transaction around it. */
  isStatement?: boolean;
}

/**
 * Runs `fn` in a transaction, or in the one already open. What waits for the commit runs after it;
 * a throw rolls back and runs the compensations.
 */
export async function withTransaction<T>(
  deps: WithTransactionDeps,
  fn: (trx: any) => Promise<T>,
): Promise<T> {
  const existing = getActiveTransactionFrame();
  if (existing) {
    return await fn(existing.trx);
  }
  if (deps.isStatement && !transactionPrelude) return await fn(deps.knex);

  const transaction: { frame: TransactionFrame | null } = { frame: null };
  let result: T;
  try {
    result = await deps.knex.transaction(async (trx: any) => {
      transaction.frame = {
        trx,
        state: "active",
        afterCommit: [],
        afterRollback: [],
      };
      return await storage.run(transaction.frame, async () => {
        if (transactionPrelude) await transactionPrelude(trx);
        return await fn(trx);
      });
    });
  } catch (err) {
    const frame = transaction.frame;
    if (frame) {
      frame.state = "closed";
      await runAfterRollback(frame.afterRollback);
      frame.afterRollback.length = 0;
      frame.afterCommit.length = 0;
    }
    throw err;
  }

  // Knex resolves transaction() only after COMMIT succeeds. A callback
  // error or commit failure skips this block and discards both queues.
  const frame = transaction.frame;
  if (!frame) throw new Error("transactionContext: transaction frame missing");
  frame.state = "closed";
  await runAfterCommit(frame.afterCommit);
  frame.afterCommit.length = 0;
  frame.afterRollback.length = 0;
  return result;
}

async function runAfterCommit(
  callbacks: Array<() => Promise<void> | void>,
): Promise<void> {
  for (const callback of callbacks) {
    try {
      await callback();
    } catch (err) {
      log.warn(
        `transactionContext: after-commit callback threw: ${String(err)}`,
      );
    }
  }
}

async function runAfterRollback(
  callbacks: Array<() => Promise<void> | void>,
): Promise<void> {
  for (let i = callbacks.length - 1; i >= 0; i--) {
    try {
      await callbacks[i]!();
    } catch (err) {
      log.warn(
        `transactionContext: rollback callback threw: ${String(err)}`,
      );
    }
  }
}
