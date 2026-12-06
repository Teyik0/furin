import type { RuntimeData } from "../client/internal/runtime-types.ts";

/**
 * Payload key listing the query params the page's server code read: sync, or
 * deferred (a promise) when deferred work may still read after the sync
 * payload. Absent: unknown, so any search change reloads.
 */
export const QUERY_READS_KEY = "__furinQueryReads";

/** Deferred reads that arrived, by their promise: read synchronously by `queryReadsOf`. */
const arrivedReads = new WeakMap<Promise<unknown>, readonly string[] | undefined>();

/** Records `data`'s deferred reads once they arrive. Call it where page data is created. */
export function watchQueryReads(data: RuntimeData): void {
  const reads = data[QUERY_READS_KEY];
  if (reads instanceof Promise) {
    reads.then(
      (value: unknown) => arrivedReads.set(reads, Array.isArray(value) ? value : undefined),
      () => undefined
    );
  }
}

/** The query params `data` was loaded with a dependency on; `undefined`: all of them. */
export function queryReadsOf(data: RuntimeData): readonly string[] | undefined {
  const reads = data[QUERY_READS_KEY];
  if (reads instanceof Promise) {
    return arrivedReads.get(reads);
  }
  return Array.isArray(reads) ? reads : undefined;
}
