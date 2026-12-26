/** Starts the BullMQ workers and the crons that `RUN_JOBS` and `RUN_CRONS` give this process. */

import { Cron } from "croner";
import type { RuntimeFlags } from "./config";
import { startDuration } from "./durations";
import { log } from "./logger";
import type { CronEntry } from "./routing/cron";
import type { JobEntry } from "./routing/job";
import type { PubSub } from "./services/pubsub";
import { formatOrphanQueueWarning, type QueueService } from "./services/queue";

/** The entries that `variable` gives this process: all, none, or the ones it names. */
function selectEntries<T extends { name: string }>(
  variable: "RUN_JOBS" | "RUN_CRONS",
  selection: RuntimeFlags["jobs"],
  entries: T[],
): T[] {
  if (selection === true) return entries;
  const names = selection || new Set<string>();
  const unknown = [...names].filter((name) => !entries.some((entry) => entry.name === name));
  if (unknown.length > 0) {
    log.warn(`${variable} names nothing that is registered: ${unknown.join(", ")}`);
  }
  const skipped = entries.filter((entry) => !names.has(entry.name));
  if (skipped.length > 0) {
    log.info(`${variable} skips ${skipped.length}: ${skipped.map((entry) => entry.name).join(", ")}`);
  }
  return entries.filter((entry) => names.has(entry.name));
}

export async function startWorkers(
  queue: QueueService,
  jobs: JobEntry[],
  selection: RuntimeFlags["jobs"],
): Promise<void> {
  // A process that only enqueues work publishes the queue metadata too.
  for (const job of jobs) queue.forJob(job.name);
  if (jobs.length === 0 || !queue.getConnection()) return;

  const selected = selectEntries("RUN_JOBS", selection, jobs);
  if (selection === false) return;
  for (const job of selected) {
    queue.createWorker(
      job.name,
      async (bullJob, _token, signal) => {
        const finish = startDuration();
        let status: "completed" | "failed" = "failed";
        try {
          const result = await job.handler({
            data: bullJob.data,
            bullJob,
            attempt: bullJob.attemptsMade,
            signal,
          });
          status = "completed";
          return result;
        } finally {
          finish({
            kind: "job",
            name: job.name,
            status,
            attempt: bullJob.attemptsMade,
            enqueuedAt: new Date(bullJob.timestamp).toISOString(),
          });
        }
      },
      job.options,
    );
  }
  const workers = selected.map((job) => `${job.name}=${job.options.concurrency ?? 1}`);
  log.info(`Started ${workers.length} BullMQ worker(s): ${workers.join(", ")}`);

  // A renamed job leaves its old queue holding jobs that nothing consumes, and only this scan shows it.
  const warning = formatOrphanQueueWarning(
    await queue.findOrphanQueues(jobs.map((job) => queue.queueNameFor(job.name))),
  );
  if (warning) log.warn(warning);
}

export function startCrons(
  pubsub: PubSub,
  crons: CronEntry[],
  selection: RuntimeFlags["crons"],
): Cron[] {
  const selected = selectEntries("RUN_CRONS", selection, crons);
  if (selected.length > 0) {
    const names = selected.map((entry) => `${entry.name}@"${entry.pattern}"`);
    log.info(`Scheduled ${selected.length} cron(s): ${names.join(", ")}`);
  }
  return selected.map((entry) => startCron(entry, pubsub));
}

/** Longer than any process can fire late, and short enough that Redis soon forgets the run. */
const CRON_CLAIM_MS = 5 * 60 * 1000;

/** Every process with `RUN_CRONS` fires at each time in the pattern; the first to claim that time runs the handler. */
function startCron({ name, pattern, handler, options }: CronEntry, pubsub: PubSub): Cron {
  return new Cron(
    pattern,
    { protect: options.overlap !== true, timezone: options.timezone },
    async (schedule: Cron) => {
      // The time in the pattern, not the clock: a process that fires late must claim the same run.
      const [due = new Date()] = schedule.previousRuns(1, new Date(Date.now() + 1));
      try {
        if (!(await pubsub.tryLock(`cron:tick:${name}:${due.getTime()}`, CRON_CLAIM_MS))) return;
      } catch (err) {
        log.warn(`[cron:${name}] claim failed; it runs anyway, perhaps twice:`, err);
      }
      try {
        await handler({ data: { name, pattern, fireDate: due } });
      } catch (err) {
        log.error(`[cron:${name}] failed:`, err);
      }
    },
  );
}
