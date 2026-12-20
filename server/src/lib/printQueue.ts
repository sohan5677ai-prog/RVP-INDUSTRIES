/**
 * Remembers whether the cabin print queue can have anything in it.
 *
 * The cabin asks for pending slips every few seconds all day, and there are a
 * handful of slips a day. Each ask used to be a Supabase query, which is billed
 * Render traffic. Now the database is read only when a slip may be waiting:
 * after a job is queued or finished here, and once a minute regardless, which
 * covers a job written by another process (a deploy overlap, a script).
 */
export const PRINT_QUEUE_RECHECK_MS = 60_000;

/** Bumped on every queue change, so a read that started before it cannot hide it. */
let version = 0;
let emptyAt: number | null = null;

/** Call after any write to PrintJob. */
export function markPrintQueueChanged(): void {
  version += 1;
  emptyAt = null;
}

/** Run `load` unless the queue is known to be empty. */
export async function loadPendingPrintJobs<T>(load: () => Promise<T[]>): Promise<T[]> {
  if (emptyAt !== null && Date.now() - emptyAt < PRINT_QUEUE_RECHECK_MS) return [];
  const startedAt = version;
  const jobs = await load();
  if (startedAt === version) emptyAt = jobs.length === 0 ? Date.now() : null;
  return jobs;
}
