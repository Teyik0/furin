import type { RuntimeData } from "../../client/internal/runtime-types.ts";
import type { SearchParamsInput } from "../../shared/search-params.ts";
import { SEARCH_READS_KEY } from "../../shared/search-reads.ts";

interface DeferredPromises {
  [key: string]: Promise<unknown>;
}

/** The query views `track()` handed out. */
const views = new WeakSet<object>();

/**
 * Whether `value` holds a query view, through plain objects and arrays: the
 * page then gets the params as they are now, so it depends on every one. A
 * promise may resolve to one: it counts as holding one.
 */
export function holdsSearchView(value: unknown): boolean {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "object" && item !== null && !seen.has(item)) {
      if (views.has(item) || item instanceof Promise) {
        return true;
      }
      seen.add(item);
      const prototype = Object.getPrototypeOf(item);
      if (Array.isArray(item) || prototype === Object.prototype || prototype === null) {
        for (const child of Object.values(item)) {
          pending.push(child);
        }
      }
    }
  }
  return false;
}

/** A page's data: what is sent now, and the fields that stream in later. */
export interface PagePayload {
  deferredPromises: DeferredPromises | undefined;
  syncData: RuntimeData;
}

/** The search params server code read, through the views `track()` hands out. */
export class SearchReads {
  /** The params the validated query can hold; `undefined`: any param. */
  readonly #declared: ReadonlySet<string> | undefined;
  /** `undefined` once code depended on every param. */
  #keys: Set<string> | undefined = new Set();
  readonly #scopes: SearchReads[] = [];

  constructor(declared: ReadonlySet<string> | undefined) {
    this.#declared = declared;
  }

  /** A view of `query` that records each param read through it. */
  track(query: SearchParamsInput): SearchParamsInput {
    const read = (key: string | symbol) => {
      if (typeof key === "string") {
        this.#keys?.add(key);
      }
    };
    const view = new Proxy(query, {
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
    views.add(view);
    return view;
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
  scope(): SearchReads {
    const scope = new SearchReads(this.#declared);
    this.#scopes.push(scope);
    return scope;
  }

  /**
   * The params read so far, less those the validated query drops (reading one
   * always gives `undefined`); `undefined` once code depended on every param.
   */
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
    const declared = this.#declared;
    return [...keys].filter((key) => declared?.has(key) ?? true);
  }
}

/**
 * Puts the params read in the payload: sync, or deferred while deferred work
 * may still read after the sync payload is sent.
 */
export function publishSearchReads(
  searchReads: SearchReads,
  syncData: RuntimeData,
  deferredPromises: DeferredPromises
): void {
  const reads = searchReads.list();
  if (reads === undefined) {
    return;
  }
  const deferred = Object.values(deferredPromises);
  if (deferred.length > 0) {
    deferredPromises[SEARCH_READS_KEY] = Promise.allSettled(deferred).then((settled) =>
      settled.some((field) => field.status === "fulfilled" && holdsSearchView(field.value))
        ? undefined
        : searchReads.list()
    );
  } else {
    syncData[SEARCH_READS_KEY] = reads;
  }
}

/**
 * The payload with the params `head()` read added to the loaders' reads, sync
 * or deferred: heads run on the sync data, after the loaders.
 */
export function withHeadSearchReads(
  { deferredPromises, syncData }: PagePayload,
  headReads: readonly string[] | undefined
): PagePayload {
  const merge = (loaderReads: unknown) =>
    headReads !== undefined && Array.isArray(loaderReads)
      ? [...new Set([...loaderReads, ...headReads])]
      : undefined;
  const late = deferredPromises?.[SEARCH_READS_KEY];
  if (late !== undefined) {
    return {
      deferredPromises: { ...deferredPromises, [SEARCH_READS_KEY]: late.then(merge) },
      syncData,
    };
  }
  if (!Object.hasOwn(syncData, SEARCH_READS_KEY)) {
    return { deferredPromises, syncData };
  }
  const { [SEARCH_READS_KEY]: syncReads, ...rest } = syncData;
  const merged = merge(syncReads);
  return {
    deferredPromises,
    syncData: merged === undefined ? rest : { ...rest, [SEARCH_READS_KEY]: merged },
  };
}
