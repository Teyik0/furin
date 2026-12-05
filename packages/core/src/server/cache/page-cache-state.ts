import { currentInstance, type FurinInstance, instanceSlot } from "../instance.ts";
import type { PageCacheAdapter } from "./page-cache.ts";

interface PageCacheAdapterState {
  adapter: PageCacheAdapter | undefined;
}

const instancePageCacheAdapter = instanceSlot<PageCacheAdapterState>(() => ({
  adapter: undefined,
}));

/** Longest a request waits on one read, lease, commit or release before rendering uncached. */
const OPERATION_BUDGET_MS = 250;
/** Consecutive failures after which requests skip the cache for `BREAKER_OPEN_MS`. */
const BREAKER_THRESHOLD = 3;
const BREAKER_OPEN_MS = 5000;

/**
 * Bounds every request-path call of `adapter` and stops calling it for a while
 * after repeated failures, so an unreachable store (a Redis client queueing
 * commands while it reconnects) costs one fast uncached render, not a hung
 * request. Invalidations pass through unbounded: they must not be dropped.
 */
function guardPageCache(adapter: PageCacheAdapter): PageCacheAdapter {
  let failures = 0;
  let openUntil = 0;
  const bounded = async <T>(
    operation: () => Promise<T>,
    onLate?: (value: T) => void
  ): Promise<T> => {
    const pending = operation();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`[furin] page cache did not answer within ${OPERATION_BUDGET_MS}ms`));
      }, OPERATION_BUDGET_MS);
    });
    try {
      const value = await Promise.race([pending, budget]);
      failures = 0;
      return value;
    } catch (error) {
      failures += 1;
      if (failures >= BREAKER_THRESHOLD) {
        openUntil = Date.now() + BREAKER_OPEN_MS;
      }
      if (timedOut && onLate !== undefined) {
        pending.then(onLate, () => undefined);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
  const run = <T>(operation: () => Promise<T>, onLate?: (value: T) => void): Promise<T> =>
    failures >= BREAKER_THRESHOLD && Date.now() < openUntil
      ? Promise.reject(new Error("[furin] page cache skipped after repeated failures"))
      : bounded(operation, onLate);
  return {
    acquire: (input) =>
      run(
        () => adapter.acquire(input),
        // A lease granted after the request gave up would block every replica until it expires.
        (lease) => {
          if (lease !== null) {
            adapter.release({ identity: input.identity, lease }).catch(() => undefined);
          }
        }
      ),
    commit: (input) => run(() => adapter.commit(input)),
    invalidate: (input) => adapter.invalidate(input),
    read: (identity) => run(() => adapter.read(identity)),
    // A held lease blocks every replica's render until it expires: release even when open.
    release: (input) => bounded(() => adapter.release(input)),
  };
}

export function getPageCacheAdapter(instance?: FurinInstance): PageCacheAdapter | undefined {
  return instancePageCacheAdapter(instance ?? currentInstance()).adapter;
}

export function setPageCacheAdapter(instance: FurinInstance, adapter: PageCacheAdapter): void {
  instancePageCacheAdapter(instance).adapter = guardPageCache(adapter);
}

export function resetPageCacheAdapter(instance: FurinInstance): void {
  instancePageCacheAdapter(instance).adapter = undefined;
}
