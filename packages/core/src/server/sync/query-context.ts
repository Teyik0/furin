import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "elysia";
import { QueryStore, setServerQueryEnvironment } from "../../client/query-store.ts";
import { toLogical } from "../../client/router/link-utils.ts";
import { bindQueryData } from "../../shared/query-bindings.ts";
import { mergeQuerySeeds, type QuerySeed, queryTags } from "../../shared/sync-query.ts";
import { getAutoInvalidateRegistry } from "../auto-invalidate/registry.ts";
import { currentInstance, instanceSlot } from "../instance.ts";
import type { LoaderResult } from "../render/loaders.ts";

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

/** Reads whose body is not exposed keep their identity and bindings for cache tags and sync. */
function transportableSeeds(seeds: readonly QuerySeed[]): QuerySeed[] {
  return seeds.map((seed) => (exposesBody(seed) ? seed : { ...seed, data: undefined }));
}

export function deferredQuerySeeds(promise: Promise<unknown>): QuerySeed[] | undefined {
  return deferredQueries.get(promise);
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
  const store = new QueryStore(origin, pageHeaders?.get("cookie") ?? undefined);
  const registry = getAutoInvalidateRegistry();
  const trackedPaths = trackedQueryPaths(currentInstance());
  const requestUrl = new URL(ctx.request.url);
  const path = toLogical(requestUrl.pathname, currentInstance().prefix) + requestUrl.search;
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
    const result = { ...(await run()) };
    resultStores.set(result, store);
    const seeds = store.dehydrate();
    if (result.type === "data" && seeds.length > 0) {
      const captured = [...((result.syncData.__furinQueries as QuerySeed[] | undefined) ?? [])];
      mergeQuerySeeds(captured, transportableSeeds(bindQueryData(result.syncData, seeds)));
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
                transportableSeeds(bindQueryData({ [key]: value }, completed))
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
