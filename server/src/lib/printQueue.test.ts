import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRINT_QUEUE_RECHECK_MS, loadPendingPrintJobs, markPrintQueueChanged } from './printQueue.js';

describe('print queue memory', () => {
  beforeEach(() => { vi.useFakeTimers(); markPrintQueueChanged(); });
  afterEach(() => vi.useRealTimers());

  it('reads the database once while the queue stays empty', async () => {
    const load = vi.fn().mockResolvedValue([]);
    for (let i = 0; i < 5; i++) expect(await loadPendingPrintJobs(load)).toEqual([]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('returns a newly queued job on the very next ask', async () => {
    await loadPendingPrintJobs(async () => []);
    markPrintQueueChanged();
    expect(await loadPendingPrintJobs(async () => ['job'])).toEqual(['job']);
  });

  it('keeps reading while a job is waiting', async () => {
    const load = vi.fn().mockResolvedValue(['job']);
    await loadPendingPrintJobs(load);
    await loadPendingPrintJobs(load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not lose a job queued while an empty read was in flight', async () => {
    await loadPendingPrintJobs(async () => { markPrintQueueChanged(); return []; });
    expect(await loadPendingPrintJobs(async () => ['job'])).toEqual(['job']);
  });

  it('rechecks after a minute for jobs written by another process', async () => {
    await loadPendingPrintJobs(async () => []);
    vi.advanceTimersByTime(PRINT_QUEUE_RECHECK_MS);
    expect(await loadPendingPrintJobs(async () => ['job'])).toEqual(['job']);
  });
});
