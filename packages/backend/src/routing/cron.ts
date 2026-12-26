/**
 * Scheduled tasks. The handler runs in the process, not in the queue. Every process with
 * `RUN_CRONS=true` keeps the schedule, and the first one to claim a time runs it.
 *
 * @example
 * export default cron("daily-digest", "0 7 * * *", async ({ data }) => {
 *   await sendDigest(data.fireDate);
 * });
 */

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CronContext {
  /** Shaped as a job's context. */
  data: {
    name: string;
    pattern: string;
    /** The scheduled time, however late the process runs it. */
    fireDate: Date;
  };
}

export type CronHandler = (ctx: CronContext) => any | Promise<any>;

export interface CronOptions {
  /** Fire while the last run is still busy. Default `false`. */
  overlap?: boolean;
  /** An IANA zone, such as "America/New_York". Default: the process's own. */
  timezone?: string;
}

export interface CronEntry {
  name: string;
  pattern: string;
  handler: CronHandler;
  options: CronOptions;
}

// ─── Global Cron Registry ────────────────────────────────────────────────────

const registeredCrons: CronEntry[] = [];

export function getCrons(): CronEntry[] {
  return [...registeredCrons];
}

export function getCron(name: string): CronEntry | undefined {
  return registeredCrons.find((c) => c.name === name);
}

export function clearCrons(): void {
  registeredCrons.length = 0;
}

// ─── Cron registration ───────────────────────────────────────────────────────

/** Register a scheduled task. Its name is its lock, so no two may share one. */
export function cron(
  name: string,
  pattern: string,
  handler: CronHandler,
  options: CronOptions = {},
): CronEntry {
  if (!name || !name.trim()) {
    throw new Error("[cron] name is required");
  }
  if (!pattern || !pattern.trim()) {
    throw new Error(`[cron] pattern is required for "${name}"`);
  }
  if (registeredCrons.some((c) => c.name === name)) {
    throw new Error(
      `[cron] duplicate cron name "${name}" — each cron must have a unique name`,
    );
  }
  const entry: CronEntry = { name, pattern, handler, options };
  registeredCrons.push(entry);
  return entry;
}
