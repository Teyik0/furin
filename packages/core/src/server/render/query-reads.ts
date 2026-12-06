import type { RuntimeData } from "../../client/internal/runtime-types.ts";
import { QUERY_READS_KEY } from "../../shared/query-reads.ts";
import type { SearchParamsInput } from "../../shared/search-params.ts";

/** The query params server code read, through the views `track()` hands out. */
export class QueryReads {
  /** `undefined` once code depended on every param. */
  #keys: Set<string> | undefined = new Set();
  readonly #scopes: QueryReads[] = [];

  /** A view of `query` that records each param read through it. */
  track(query: SearchParamsInput): SearchParamsInput {
    const read = (key: string | symbol) => {
      if (typeof key === "string") {
        this.#keys?.add(key);
      }
    };
    return new Proxy(query, {
      get: (target, key, receiver) => {
        read(key);
        return Reflect.get(target, key, receiver);
      },
      has: (target, key) => {
        read(key);
        return Reflect.has(target, key);
      },
      // `Object.hasOwn(query, key)`, `query.hasOwnProperty(key)`.
      getOwnPropertyDescriptor: (target, key) => {
        read(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      // Spread, Object.keys, JSON.stringify: the code may depend on any param.
      ownKeys: (target) => {
        this.#keys = undefined;
        return Reflect.ownKeys(target);
      },
    });
  }

  /** A view of `request` whose URL read counts as reading every param. */
  trackRequest(request: Request): Request {
    return new Proxy(request, {
      get: (target, key) => {
        if (key === "url") {
          this.#keys = undefined;
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /** Records reads made elsewhere (a cached segment's); `undefined`: every param. */
  record(keys: readonly string[] | undefined): void {
    if (keys === undefined) {
      this.#keys = undefined;
      return;
    }
    for (const key of keys) {
      this.#keys?.add(key);
    }
  }

  /** A tracker whose reads also count as this one's. */
  scope(): QueryReads {
    const scope = new QueryReads();
    this.#scopes.push(scope);
    return scope;
  }

  /** The params read so far; `undefined` once code depended on every param. */
  list(): string[] | undefined {
    if (this.#keys === undefined) {
      return;
    }
    const keys = new Set(this.#keys);
    for (const scope of this.#scopes) {
      const scoped = scope.list();
      if (scoped === undefined) {
        return;
      }
      for (const key of scoped) {
        keys.add(key);
      }
    }
    return [...keys];
  }
}

/**
 * Puts the params read in the payload (none when `unknown`): sync, or deferred
 * while deferred work may still read after the sync payload is sent.
 */
export function publishQueryReads(
  queryReads: QueryReads,
  unknown: boolean,
  syncData: RuntimeData,
  deferredPromises: { [key: string]: Promise<unknown> }
): void {
  if (unknown || queryReads.list() === undefined) {
    return;
  }
  const deferred = Object.values(deferredPromises);
  if (deferred.length > 0) {
    deferredPromises[QUERY_READS_KEY] = Promise.allSettled(deferred).then(() => queryReads.list());
  } else {
    syncData[QUERY_READS_KEY] = queryReads.list();
  }
}

/**
 * The payload with the params `head()` read added to the loaders' reads, sync
 * or deferred: heads run on the sync data, after the loaders.
 */
export function withHeadQueryReads(
  syncData: RuntimeData,
  deferredPromises: { [key: string]: Promise<unknown> } | undefined,
  headReads: readonly string[] | undefined
): { deferredPromises: { [key: string]: Promise<unknown> } | undefined; syncData: RuntimeData } {
  const merge = (loaderReads: unknown) =>
    headReads !== undefined && Array.isArray(loaderReads)
      ? [...new Set([...loaderReads, ...headReads])]
      : undefined;
  const late = deferredPromises?.[QUERY_READS_KEY];
  if (late !== undefined) {
    return {
      deferredPromises: { ...deferredPromises, [QUERY_READS_KEY]: late.then(merge) },
      syncData,
    };
  }
  if (!Object.hasOwn(syncData, QUERY_READS_KEY)) {
    return { deferredPromises, syncData };
  }
  const { [QUERY_READS_KEY]: syncReads, ...rest } = syncData;
  const merged = merge(syncReads);
  return {
    deferredPromises,
    syncData: merged === undefined ? rest : { ...rest, [QUERY_READS_KEY]: merged },
  };
}
