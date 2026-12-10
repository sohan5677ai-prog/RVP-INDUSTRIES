import type { NextFunction, Request, Response } from 'express';

/**
 * Short-lived cache for heavy, read-only report computations (GST Hub's
 * bills-vs-2B and sales check run on most hub pages, several at once).
 *
 * Never stale after a change: every non-GET API request clears it, both when
 * it arrives and when it finishes (so a read that started during the write
 * can't park old numbers). Concurrent callers share one in-flight run.
 */
const TTL_MS = 60_000;
type Entry = { at: number; value: Promise<unknown>; gen: number };
const store = new Map<string, Entry>();
let generation = 0;

export function cached<T>(key: string, fn: () => Promise<T>, ttlMs = TTL_MS): Promise<T> {
  const hit = store.get(key);
  if (hit && hit.gen === generation && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
  const gen = generation;
  const value = fn().catch((err) => {
    if (store.get(key)?.value === value) store.delete(key);
    throw err;
  });
  store.set(key, { at: Date.now(), value, gen });
  return value;
}

export function clearComputeCache() {
  generation++;
  store.clear();
}

/** Express middleware: any write anywhere in the API empties the cache. */
export function clearComputeCacheOnWrite(req: Request, res: Response, next: NextFunction) {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    clearComputeCache();
    res.on('finish', clearComputeCache);
  }
  next();
}

/** True when `now` is "the present", so a result computed for it can be shared. */
export function isNow(now: Date | undefined): boolean {
  return !now || Math.abs(now.getTime() - Date.now()) < 5_000;
}
