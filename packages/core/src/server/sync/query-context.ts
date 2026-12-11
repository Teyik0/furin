import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "elysia";
import { QueryStore, setServerQueryEnvironment } from "../../client/query-store.ts";
import { toLogical } from "../../client/router/link-utils.ts";
import { bindQueryData } from "../../shared/query-bindings.ts";
import { mergeQuerySeeds, type QuerySeed, queryTags } from "../../shared/sync-query.ts";
import { getAutoInvalidateRegistry } from "../auto-invalidate/registry.ts";
import {
  currentInstance,
  type FurinInstance,
  instanceSlot,
  isNavigationDataRequest,
} from "../instance.ts";
import type { LoaderResult } from "../render/loaders.ts";
import { siteCacheKey } from "../site.ts";

interface QueryContext {
  onRead: () => void;
  origin: string;
  store: QueryStore;
}
const QUERY_CONTEXT = Symbol.for("furin.query.server-context.v1");
const contextGlobal = globalThis as typeof globalThis & {
  [QUERY_CONTEXT]?: AsyncLocalStorage<QueryContext>;
};
const contexts = (contextGlobal[QUERY_CONTEXT] ??= new AsyncLocalStorage<QueryContext>());
setServerQueryEnvironment(() => contexts.getStore());
const trackedQueryPaths = instanceSlot(() => new Set<string>());
const deferredQueries = new WeakMap<Promise<unknown>, QuerySeed[]>();
const deferredSources = new WeakMap<Promise<unknown>, Promise<unknown>>();
const cursorReaders = instanceSlot<{
  inFlight: Promise<string | undefined> | undefined;
  read: (() => Promise<string>) | undefined;
}>(() => ({ inFlight: undefined, read: undefined }));
const snapshotCursors = new WeakMap<Request, Promise<string | undefined>>();
/** How long a document waits for the cursor before it renders without one. */
const CURSOR_READ_TIMEOUT_MS = 2000;
/** Loader-data key of the journal cursor read before a document's loaders ran. */
export const SYNC_CURSOR_KEY = "__furinSyncCursor";

/** Lets documents of `instance` carry the cursor of its local Sync journal. */
export function bindSyncSnapshotCursor(instance: FurinInstance, read: () => Promise<string>): void {
  cursorReaders(instance).read = read;
}

/**
 * Read once per document request, before any of its loaders: every write it misses is
 * replayed by the browser's catch-up. Navigation data does not reseed the browser.
 */
function snapshotCursor(request: Request): Promise<string | undefined> | undefined {
  const readers = cursorReaders(currentInstance());
  const { read } = readers;
  if (read === undefined || isNavigationDataRequest()) {
    return;
  }
  let cursor = snapshotCursors.get(request);
  if (!cursor) {
    // Documents share a read still in flight: its cursor is never newer than what their
    // loaders see, and a hung adapter holds one read, not one per request.
    readers.inFlight ??= read()
      .catch(() => undefined)
      .finally(() => {
        readers.inFlight = undefined;
      });
    // A failed or hung read only costs the browser a replay from zero.
    let timer: Timer | undefined;
    cursor = Promise.race([
      readers.inFlight,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, CURSOR_READ_TIMEOUT_MS, undefined);
      }),
    ]).finally(() => clearTimeout(timer));
    snapshotCursors.set(request, cursor);
  }
  return cursor;
}
const resultStores = new WeakMap<LoaderResult, QueryStore>();

/**
 * A response body may only travel when the loader output already exposes all of it by identity:
 * the whole response, or every top-level value of a response object.
 */
function exposesBody(seed: QuerySeed): boolean {
  const bound = new Set(
    seed.bindings?.map((binding) =>
      binding.source.reduce<unknown>(
        (value, key) => (value as { [field: string]: unknown })[key],
        seed.data
      )
    )
  );
  if (bound.has(seed.data)) {
    return true;
  }
  const { data } = seed;
  return (
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    Object.values(data).every((value) => bound.has(value))
  );
}

/**
 * Reads whose body is not exposed keep their identity and bindings for cache tags and sync.
 * A public page is cached for every visitor: a session-bound read is only a dependency there.
 */
function transportableSeeds(seeds: readonly QuerySeed[], publicPage: boolean): QuerySeed[] {
  return seeds.map((seed) => {
    if (publicPage && seed.identity.session !== undefined) {
      // A dependency only (cache tags, loader refreshes): neither the session nor its body.
      const { session: _session, ...identity } = seed.identity;
      return { ...seed, data: undefined, identity };
    }
    return exposesBody(seed) ? seed : { ...seed, data: undefined };
  });
}

export function deferredQuerySeeds(promise: Promise<unknown>): QuerySeed[] | undefined {
  return deferredQueries.get(deferredSources.get(promise) ?? promise);
}

/** `relay` settles with `source` (an abortable wait): it carries the queries `source` read. */
export function relayDeferredQueries(relay: Promise<unknown>, source: Promise<unknown>): void {
  deferredSources.set(relay, source);
}

/** Runs `run`, calling `onRead` for each Sync query it reads; the enclosing capture still sees them. */
export function observeQueryReads<Result>(run: () => Result, onRead: () => void): Result {
  const context = contexts.getStore();
  if (!context) {
    return run();
  }
  return contexts.run(
    {
      ...context,
      onRead: () => {
        onRead();
        context.onRead();
      },
    },
    run
  );
}

/** The store the loaders filled: the document renders `useQuery` from the same reads. */
export function loaderQueryStore(result: LoaderResult): QueryStore | undefined {
  return resultStores.get(result);
}

/** A copy of a loader result (`{ ...result, … }`) still renders from the loaders' reads. */
export function withLoaderQueries<Result extends LoaderResult>(
  copy: Result,
  source: LoaderResult
): Result {
  const store = resultStores.get(source);
  if (store) {
    resultStores.set(copy, store);
  }
  return copy;
}

/**
 * `pageHeaders` is set only where loaders may read the request: there, a read forwarding the
 * page's own cookie is the read the browser makes itself.
 */
export function captureQueryReads<Result extends LoaderResult>(
  ctx: Context,
  pageHeaders: Headers | undefined,
  run: () => Promise<Result>,
  owner?: "eden-request-queries"
): Promise<Result> {
  const { origin } = new URL(ctx.request.url);
  const publicPage = pageHeaders === undefined;
  const store = publicPage
    ? QueryStore.forPublicPage(origin)
    : new QueryStore(origin, pageHeaders.get("cookie") ?? undefined);
  const registry = getAutoInvalidateRegistry();
  const trackedPaths = trackedQueryPaths(currentInstance());
  const requestUrl = new URL(ctx.request.url);
  // Under `furin({ site })`, as the render caches key it: each site its own tags.
  const path = siteCacheKey(
    toLogical(requestUrl.pathname, currentInstance().prefix) + requestUrl.search
  );
  const onRead = () => {
    const seeds = store.dehydrate();
    registry.registerLoaderTags(
      path,
      seeds.flatMap((seed) => queryTags(seed.identity)),
      owner ?? "eden-queries"
    );
    trackedPaths.delete(path);
    if (seeds.length > 0) {
      trackedPaths.add(path);
    }
    // Discovery metadata is bounded like the render caches, including uncached SSR paths.
    if (trackedPaths.size > 1000) {
      const oldest = trackedPaths.values().next().value;
      if (oldest !== undefined) {
        trackedPaths.delete(oldest);
        registry.unregisterPath(oldest, "eden-queries");
        registry.unregisterPath(oldest, "eden-request-queries");
      }
    }
  };
  return contexts.run({ origin, store, onRead }, async () => {
    // Without Sync, loaders start in the same tick.
    const pending = snapshotCursor(ctx.request);
    const cursor = pending && (await pending);
    const result = { ...(await run()) };
    if (cursor !== undefined && "syncData" in result) {
      result.syncData = { ...result.syncData, [SYNC_CURSOR_KEY]: cursor };
    }
    resultStores.set(result, store);
    const seeds = store.dehydrate();
    if (result.type === "data" && seeds.length > 0) {
      const captured = [...((result.syncData.__furinQueries as QuerySeed[] | undefined) ?? [])];
      mergeQuerySeeds(
        captured,
        transportableSeeds(bindQueryData(result.syncData, seeds), publicPage)
      );
      result.syncData = { ...result.syncData, __furinQueries: captured };
    }
    if (result.type === "data" && result.deferredPromises) {
      for (const [key, promise] of Object.entries(result.deferredPromises)) {
        promise
          .then((value) => {
            const completed = store.dehydrate();
            if (completed.length > 0) {
              const captured = deferredQueries.get(promise) ?? [];
              mergeQuerySeeds(
                captured,
                transportableSeeds(bindQueryData({ [key]: value }, completed), publicPage)
              );
              deferredQueries.set(promise, captured);
            }
          })
          .catch(() => undefined);
      }
    }
    return result;
  });
}
