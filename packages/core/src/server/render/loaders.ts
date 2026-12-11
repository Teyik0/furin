import type { Context } from "elysia";
import type {
  RuntimeData,
  RuntimePage,
  RuntimeRoute,
} from "../../client/internal/runtime-types.ts";
import { selectRouteBoundary } from "../../client/route-element.tsx";
import { isDeferred } from "../../shared/defer.ts";
import type { FurinNotFoundError } from "../../shared/not-found.ts";
import { ROUTE_MATCHES_KEY } from "../../shared/route-matches.ts";
import type { SearchParamsInput } from "../../shared/search-params.ts";
import { canonicalCacheRequest } from "../cache/route-cache.ts";
import { getLogger } from "../context-logger.ts";
import { localeField, localeOfParams } from "../i18n.ts";
import { isDevelopment } from "../instance.ts";
import { resolveRouteRevalidate } from "../router/patterns.ts";
import { declaredQueryParams } from "../router/schemas.ts";
import type { ResolvedRoute } from "../router/types.ts";
import { type SiteFields, siteFields } from "../site.ts";
import { captureQueryReads } from "../sync/query-context.ts";
import { LayoutKeeps } from "./layout-keep.ts";
import { isHttpRedirect, normalizeLoaderError } from "./loader-errors.ts";
import {
  assertNoShadowedParentFields,
  claimDeferredPromises,
  flattenSegments,
  NO_SEGMENT_DATA,
  type SegmentData,
  splitOneLoaderResult,
  warnParentDataCollisions,
} from "./loader-segments.ts";
import { cacheMixedPublicLoader } from "./mixed-cache.ts";
import { observeLoader } from "./observe-loader.ts";
import {
  requestFieldPromises,
  requestKeysBySegment,
  runRequestLoaderFields,
} from "./request-loaders.ts";
import { holdsSearchView, publishSearchReads, SearchReads } from "./search-reads.ts";

export type LoaderResult =
  | {
      type: "data";
      /**
       * Synchronous (JSON-serialisable) loader fields. Injected into the initial
       * HTML shell as `__FURIN_DATA__` / the deferred registry's `_data` object.
       */
      syncData: RuntimeData;
      /**
       * Promise-valued fields from a `defer()` return. `undefined` when the page
       * loader did not call `defer()`. Streamed as late `<script>` resolution
       * chunks (SSR) or as NDJSON chunks via `?_furin=data` (SPA nav).
       */
      deferredPromises: Record<string, Promise<unknown>> | undefined;
      headers: Record<string, string>;
    }
  | { type: "redirect"; response: Response }
  | {
      type: "not-found";
      error: FurinNotFoundError;
      headers: Record<string, string>;
      syncData: { [key: string]: unknown };
      deferredPromises?: { [key: string]: Promise<unknown> };
    }
  | {
      type: "error";
      /**
       * Original thrown value, kept for digest computation and server logging.
       * For thrown `Response` objects this is the Response instance whose body
       * has already been consumed by `runLoaders` (do NOT read it again).
       */
      error: unknown;
      /** HTTP status to return. Default 500; sourced from thrown Responses and Eden problems. */
      status: number;
      /**
       * Safe public message extracted at the loader boundary. For thrown
       * `Response` objects: response body or `statusText`. For thrown `Error`
       * values carrying an Eden problem: its detail or title. For other
       * `Error` / non-Error values: a generic "Something went wrong" string (the raw
       * error/message is never leaked here — `errorMessageOf` decides what to
       * surface from the original `error` value when an `.error()` fallback
       * exists).
       */
      message: string;
      headers: Record<string, string>;
      syncData: { [key: string]: unknown };
      deferredPromises?: { [key: string]: Promise<unknown> };
    };

/** An ancestor loader and the public field names it may return (`null`: unknown). */
interface ParentProducer {
  keys: readonly string[] | null;
  /** A kept layout's loader starts only when a descendant reads a field it may return. */
  result: () => Promise<RuntimeData>;
}

/**
 * Resolves a parent field from its deepest producer, so a field waits only
 * for the ancestors that may return it, not for every ancestor. Producers are
 * walked deepest first and the first one that returns the key wins (deepest
 * wins, as when layout results are merged). Without build-time keys every
 * ancestor is a possible producer.
 */
async function resolveParentField(producers: readonly ParentProducer[], key: string) {
  for (let index = producers.length - 1; index >= 0; index -= 1) {
    const producer = producers[index];
    if (producer && (producer.keys === null || producer.keys.includes(key))) {
      // biome-ignore lint/performance/noAwaitInLoops: a shallower producer only matters when every deeper one lacks the key.
      const data = await producer.result();
      if (Object.hasOwn(data, key)) {
        return data[key];
      }
    }
  }
}

/**
 * Wraps the Elysia context so that any property NOT present on `ctx` is
 * returned as an individual `Promise<value>` that settles as soon as the
 * deepest ancestor able to return it settles. Inherited request fields use
 * their own promises, independent of public parent loaders. Properties that
 * ARE present on `ctx` (request, params, set, …) are returned as-is.
 *
 * A per-prop cache ensures the same Promise instance is returned on repeated
 * access of the same field (stable reference for Promise.all etc.).
 */
function createLoaderCtx(
  ctx: RuntimeData,
  producers: readonly ParentProducer[],
  inheritedRequestFields: Record<string, Promise<unknown>> | undefined,
  contextReads: Map<string, unknown>,
  onParentFieldAccess?: (key: string) => void
): RuntimeData {
  const cache = new Map<string, Promise<unknown>>();
  return new Proxy(ctx, {
    get(target, prop: string | symbol) {
      if (typeof prop !== "string") {
        return Reflect.get(target, prop);
      }
      // Short-circuit well-known Promise/serialisation introspection keys so
      // the proxy is never treated as a thenable by Promise.resolve() or
      // JSON.stringify(), which would cause silent infinite loops or wrong types.
      if (prop === "then" || prop === "catch" || prop === "finally" || prop === "toJSON") {
        return Reflect.get(target, prop);
      }
      // Kiana keeps status/problem/redirect/defer and decorators on the
      // Elysia context prototype. Preserve those while excluding generic
      // Object.prototype keys that may legitimately be parent loader data.
      if (
        Object.hasOwn(target, prop) ||
        (prop in target && !Object.hasOwn(Object.prototype, prop))
      ) {
        const value = target[prop];
        contextReads.set(prop, value);
        return value;
      }
      if (inheritedRequestFields && Object.hasOwn(inheritedRequestFields, prop)) {
        return inheritedRequestFields[prop];
      }
      // Everything else is a parent-data field → individual lazy Promise.
      onParentFieldAccess?.(prop);
      let entry = cache.get(prop);
      if (!entry) {
        entry = resolveParentField(producers, prop);
        // A loader may read a field it never awaits; the request still fails
        // through the ancestor's own promise, so this one must not crash it.
        entry.catch(() => undefined);
        cache.set(prop, entry);
      }
      return entry;
    },
  });
}

function startSegmentLoader(
  route: ResolvedRoute,
  ctx: Context,
  segment: RuntimeRoute | RuntimePage,
  index: number,
  label: string,
  producers: readonly ParentProducer[],
  publicProducers: readonly ParentProducer[],
  publicParent: Promise<RuntimeData>,
  inheritedRequestFields: Record<string, Promise<unknown>> | undefined,
  ctxRecord: RuntimeData,
  publicCtxRecord: RuntimeData,
  mixed: boolean,
  contextReads: Map<string, unknown>,
  segmentReads: SearchReads
): Promise<RuntimeData> {
  const publicSegment = mixed && (segment.mode ?? route.mode) !== "ssr";
  const parentFieldsRead = new Set<string>();
  const context = publicSegment ? publicCtxRecord : ctxRecord;
  const loaderCtx = createLoaderCtx(
    // Own copies of the fields, getters unread, so rest and spread keep them.
    Object.create(Object.getPrototypeOf(context), {
      ...Object.getOwnPropertyDescriptors(context),
      query: {
        configurable: true,
        enumerable: true,
        value: segmentReads.track((context.query ?? {}) as SearchParamsInput),
        writable: true,
      },
    }),
    publicSegment ? publicProducers : producers,
    publicSegment ? undefined : inheritedRequestFields,
    contextReads,
    publicSegment ? (key) => parentFieldsRead.add(key) : undefined
  );
  return observeLoader(
    () => {
      const run = async () => {
        const data = claimDeferredPromises((await segment.loader?.(loaderCtx)) ?? {});
        // A deferred field is checked once it settled (`publishSearchReads`).
        const sent = isDeferred(data)
          ? Object.values(data).filter((value) => !(value instanceof Promise))
          : data;
        if (holdsSearchView(sent)) {
          segmentReads.record(undefined);
        }
        return data;
      };
      return publicSegment
        ? cacheMixedPublicLoader(
            route,
            ctx,
            segment,
            index,
            publicParent,
            parentFieldsRead,
            segmentReads,
            run
          )
        : run();
    },
    label,
    ctx.path,
    route.pattern
  );
}

/**
 * A descendant may read a kept layout's field after its first await, and a
 * `head()` may read one (`startHeadReads` starts those): the layout then ran,
 * and its data is sent.
 */
async function collectLateLayouts(
  route: ResolvedRoute,
  loaderMap: ReadonlyMap<RuntimeRoute, Promise<RuntimeData>>,
  chainResults: (RuntimeData | undefined)[],
  startHeadReads: () => boolean
): Promise<void> {
  do {
    // biome-ignore lint/performance/noAwaitInLoops: a head may read another kept layout only once the first loaded.
    const results = await Promise.all(route.routeChain.map((entry) => loaderMap.get(entry)));
    for (const [index, result] of results.entries()) {
      chainResults[index] ??= result;
    }
  } while (startHeadReads());
}

async function recoverLoaderError(
  route: ResolvedRoute,
  ctx: Context,
  error: unknown,
  loaderMap: Map<RuntimeRoute, Promise<RuntimeData>>,
  requestFields: ReturnType<typeof runRequestLoaderFields>,
  keeps: LayoutKeeps
): Promise<Exclude<LoaderResult, { type: "data" }>> {
  let failure = error;
  const segments: SegmentData[] = [];
  const kept = new Set<number>();
  for (const [index, segment] of route.routeChain.entries()) {
    if (keeps.requested(index) && !loaderMap.has(segment)) {
      kept.add(index);
    }
    if (
      (segment.loader && !loaderMap.has(segment) && !kept.has(index)) ||
      (segment.requestLoader && !requestFields?.resultsByLoader[index])
    ) {
      break;
    }
    try {
      // biome-ignore lint/performance/noAwaitInLoops: recover already-started ancestors in route order, stopping at the first failure.
      const [publicData, requestData] = await Promise.all([
        loaderMap.get(segment),
        requestFields?.resultsByLoader[index],
      ]);
      const own = splitOneLoaderResult(publicData ?? {});
      if (requestData) {
        const fields = Object.fromEntries(
          Object.entries(requestData).map(([key, value]) => [key, Promise.resolve(value)])
        );
        Object.assign(own.deferred, requestFieldPromises(route, fields, own.sync, own.deferred));
      }
      segments.push(own);
    } catch (parentError) {
      failure = parentError;
      break;
    }
  }
  // Only the segments before the failure keep data; the renderer appends the
  // failed segment's match.
  const { allSync, allDeferred, matches } = flattenSegments(segments, undefined);
  keeps.mark(route, ctx, matches, (index) => kept.has(index));
  const syncData = {
    ...allSync,
    [ROUTE_MATCHES_KEY]: matches,
    ...localeField(ctx.params),
    params: ctx.params,
    path: ctx.path,
    query: ctx.query,
  };
  const headers: Record<string, string> = {};
  Object.assign(headers, ctx.set.headers);
  const result = await normalizeLoaderError(
    failure,
    headers,
    syncData,
    Object.keys(allDeferred).length > 0 ? allDeferred : undefined
  );
  if (result.type === "not-found" && isDevelopment()) {
    warnUnhandledNotFound(route, matches.length);
  }
  return result;
}

const warnedNotFoundFiles = new Set<string>();

/**
 * Development: a loader's `notFound()` with no `.notFound()` on its route or
 * above it renders the built-in screen. Warns once per route file.
 */
function warnUnhandledNotFound(route: ResolvedRoute, failedIndex: number): void {
  const [root] = route.routeChain;
  const { component } = selectRouteBoundary(
    route.segmentBoundaries,
    { error: undefined, notFound: root?.notFoundComponent },
    failedIndex,
    "notFound"
  );
  // The page's own chain entry has no source path: it is the page file.
  const file = route.routeChain[failedIndex]?.sourcePath ?? route.path;
  if (component !== undefined || warnedNotFoundFiles.has(file)) {
    return;
  }
  warnedNotFoundFiles.add(file);
  console.warn(
    `[furin] ${file}: a loader called notFound(), but no .notFound() boundary is declared on this route or above it, so Furin renders its built-in 404 screen. Declare .notFound(Component) on this route, on a layout above it, or on the root route in ${root?.sourcePath ?? "the root layout"}.`
  );
}

function loaderContexts(
  route: ResolvedRoute,
  ctx: Context,
  includeRequestData: boolean,
  mixed: boolean,
  site: SiteFields
): { ctxRecord: { [key: string]: unknown }; publicCtxRecord: { [key: string]: unknown } } {
  // Inject `log` so loaders can destructure it directly as `({ log })`.
  // getLogger() resolves the correct logger for every rendering context:
  // live request → evlog request-scoped logger, synthetic render → detached
  // createLogger() from runInSyntheticRenderScope, outside any context → no-op.
  const ctxRecord = includeRequestData
    ? Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, localeField(ctx.params), site, {
        log: getLogger(),
      })
    : createPublicLoaderContext(ctx, site);
  // Cached public segments see only the query their cache key carries.
  const publicCtxRecord = mixed
    ? createPublicLoaderContext(canonicalCacheRequest(route, ctx.path, ctx).ctx, site)
    : ctxRecord;
  return { ctxRecord, publicCtxRecord };
}

async function runLoadersInternal(
  route: ResolvedRoute,
  ctx: Context,
  includeRequestData: boolean,
  mixed: boolean,
  keep: ReadonlySet<string>
): Promise<LoaderResult> {
  const loaderMap = new Map<RuntimeRoute, Promise<RuntimeData>>();
  const keeps = new LayoutKeeps(keep);
  const searchReads = new SearchReads(declaredQueryParams(route.routeChain));
  let requestFields: ReturnType<typeof runRequestLoaderFields>;
  try {
    const pendingSite = siteFields();
    const site = pendingSite instanceof Promise ? await pendingSite : pendingSite;
    requestFields = includeRequestData ? runRequestLoaderFields(route, ctx, site) : undefined;
    const { ctxRecord, publicCtxRecord } = loaderContexts(
      route,
      ctx,
      includeRequestData,
      mixed,
      site
    );

    // All loaders in the chain start immediately. Each receives a Proxy where
    // parent-data fields are individually-awaitable Promises. The loader opts
    // in to waiting by doing `await user` (or `Promise.all([user, org])`),
    // which waits only for the ancestors that may return `user`; if it never
    // awaits a parent field it runs in full parallel.
    let publicParentPromise: Promise<RuntimeData> = Promise.resolve({});
    const producers: ParentProducer[] = [];
    const publicProducers: ParentProducer[] = [];
    // Context keys each loader read, root → page, to catch a parent field of
    // the same name that the read shadowed.
    const contextReads: Map<string, unknown>[] = [];

    let loaderIndex = 0;
    for (const [routeIndex, r] of route.routeChain.entries()) {
      const publicParent = publicParentPromise;
      const privateSegment = mixed && (r.mode ?? route.mode) === "ssr";
      const reads = new Map<string, unknown>();
      contextReads.push(reads);

      if (r.loader) {
        const index = loaderIndex;
        const ancestors = [...producers];
        const publicAncestors = [...publicProducers];
        // `staleTime` is SSR-only, so only a run with request data offers layouts.
        const layoutReads = searchReads.scope();
        const load = keeps.schedule(route, routeIndex, ctx, includeRequestData, layoutReads, () => {
          const promise = startSegmentLoader(
            route,
            ctx,
            r,
            index,
            `layout:${index}`,
            ancestors,
            publicAncestors,
            publicParent,
            requestFields?.fieldsByLoader[routeIndex - 1],
            ctxRecord,
            publicCtxRecord,
            mixed,
            reads,
            layoutReads
          );
          loaderMap.set(r, promise);
          return promise;
        });
        loaderIndex += 1;
        const producer = {
          keys: route.loaderKeysByLoader?.[routeIndex] ?? null,
          result: load,
        };
        producers.push(producer);
        if (mixed && !privateSegment) {
          publicProducers.push(producer);
          publicParentPromise = Promise.all([publicParent, load()]).then(([acc, own]) => ({
            ...acc,
            ...own,
          }));
          publicParentPromise.catch(() => {
            /* suppress unhandled-rejection warning */
          });
        }
      }
    }

    // Page loader receives all route-chain fields as individual Promises.
    const pageReads = new Map<string, unknown>();
    contextReads.push(pageReads);
    const pagePromise: Promise<RuntimeData> = route.page.loader
      ? startSegmentLoader(
          route,
          ctx,
          route.page,
          route.routeChain.length,
          "page",
          producers,
          publicProducers,
          publicParentPromise,
          requestFields?.fields,
          ctxRecord,
          publicCtxRecord,
          mixed,
          pageReads,
          searchReads.scope()
        )
      : Promise.resolve({});

    // Await everything in parallel. Segments are ordered root → … → page so
    // later loaders (page last) overwrite earlier ones on key collision.
    const [pageResult, ...chainResults] = await Promise.all([
      pagePromise,
      ...route.routeChain.map((entry) => loaderMap.get(entry)),
    ]);
    // Any loader wrapped with `defer()` (page OR route/layout) contributes its
    // Promise-valued fields to `allDeferred` and its scalars to `allSync`.
    // Non-deferred loaders keep everything in `allSync` — even Promise values,
    // since only an explicit `defer()` opts into streaming.
    const flatten = () =>
      flattenSegments(
        [
          ...chainResults.map((result) =>
            result === undefined ? NO_SEGMENT_DATA : splitOneLoaderResult(result)
          ),
          splitOneLoaderResult(pageResult),
        ],
        requestKeysBySegment(route)
      );
    // The navigation payload carries the heads: a kept layout a head() reads loads too.
    await collectLateLayouts(route, loaderMap, chainResults, () =>
      keeps.startHeadReads(route, () => {
        const { allSync, matches } = flatten();
        const { params, path, query } = ctx;
        return { ...allSync, [ROUTE_MATCHES_KEY]: matches, params, path, query };
      })
    );
    await requestFields?.noFieldCompletion;
    warnParentDataCollisions(chainResults, ctx.path);
    const headers: Record<string, string> = {};
    Object.assign(headers, ctx.set.headers);
    const { allSync, allDeferred, matches } = flatten();
    assertNoShadowedParentFields(chainResults, contextReads);
    keeps.mark(route, ctx, matches, (index) => chainResults[index] === undefined);
    if (requestFields !== undefined) {
      Object.assign(
        allDeferred,
        requestFieldPromises(route, requestFields.fields, allSync, allDeferred)
      );
    }

    // Route context is always injected into syncData so components receive
    // params, query and path regardless of the serialisation path (SSR, SPA
    // nav, dev cache).
    Object.assign(allSync, localeField(ctx.params));
    allSync.params = ctx.params;
    allSync.path = ctx.path;
    allSync.query = ctx.query;
    allSync[ROUTE_MATCHES_KEY] = matches;
    publishPageSearchReads(route, searchReads, allSync, allDeferred);
    return {
      deferredPromises: Object.keys(allDeferred).length > 0 ? allDeferred : undefined,
      headers,
      syncData: allSync,
      type: "data",
    };
  } catch (err) {
    if (err instanceof Response && isHttpRedirect(err)) {
      return { response: err, type: "redirect" };
    }
    return recoverLoaderError(route, ctx, err, loaderMap, requestFields, keeps);
  }
}

/**
 * Publishes the params read, unless a request loader may read the query: it
 * runs per request, after a cached page recorded its reads.
 */
function publishPageSearchReads(
  route: ResolvedRoute,
  searchReads: SearchReads,
  syncData: RuntimeData,
  deferredPromises: { [key: string]: Promise<unknown> }
): void {
  const untracked = route.routeChain.some((entry) => entry.requestLoader !== undefined);
  if (!untracked) {
    publishSearchReads(searchReads, syncData, deferredPromises);
  }
}

function createPublicLoaderContext(ctx: Context, site: SiteFields): { [key: string]: unknown } {
  const publicContext = {} as { [key: string]: unknown };
  const fail = (): never => {
    throw new Error(
      "[furin] Cached public loaders cannot access request, cookie, headers, or set. Move request-specific work to requestLoader."
    );
  };
  const locale = localeOfParams(ctx.params);
  Object.defineProperties(publicContext, {
    cookie: { enumerable: true, get: fail },
    headers: { enumerable: true, get: fail },
    ...(locale === undefined ? {} : { locale: { enumerable: true, value: locale } }),
    log: { enumerable: true, value: getLogger() },
    params: { enumerable: true, value: ctx.params },
    path: { enumerable: true, value: ctx.path },
    query: { enumerable: true, value: ctx.query },
    redirect: { enumerable: true, value: ctx.redirect },
    request: { enumerable: true, get: fail },
    set: { enumerable: true, get: fail },
    ...Object.fromEntries(
      Object.entries(site).map(([key, value]) => [key, { enumerable: true, value }])
    ),
  });
  return publicContext;
}

const NO_KEEP: ReadonlySet<string> = new Set();

export function runLoaders(route: ResolvedRoute, ctx: Context): Promise<LoaderResult> {
  return captureQueryReads(ctx, ctx.request.headers, () =>
    runLoadersInternal(route, ctx, true, false, NO_KEEP)
  );
}

/**
 * Navigation data of a page whose layouts load per request: layouts named by
 * a `keep` token skip their loader unless a descendant reads their fields.
 */
export function runNavigationLoaders(
  route: ResolvedRoute,
  ctx: Context,
  keep: ReadonlySet<string>
): Promise<LoaderResult> {
  return captureQueryReads(ctx, ctx.request.headers, () =>
    runLoadersInternal(route, ctx, true, hasMixedLoaderModes(route), keep)
  );
}

export function runPublicLoaders(route: ResolvedRoute, ctx: Context): Promise<LoaderResult> {
  return captureQueryReads(ctx, undefined, () =>
    runLoadersInternal(route, ctx, false, false, NO_KEEP)
  );
}

export function hasSsrLoaderAncestor(route: ResolvedRoute): boolean {
  return route.routeChain.some((entry) => entry.mode === "ssr" && entry.loader !== undefined);
}

export function hasMixedLoaderModes(route: ResolvedRoute): boolean {
  const pageRevalidate =
    route.mode === "isr" ? (resolveRouteRevalidate(route.page) ?? 60) : undefined;
  return route.routeChain.some(
    (entry) =>
      entry.loader !== undefined &&
      entry.mode !== undefined &&
      (entry.mode !== route.mode ||
        (entry.mode === "isr" && (entry.revalidate ?? 60) !== pageRevalidate))
  );
}

export function runMixedLoaders(route: ResolvedRoute, ctx: Context): Promise<LoaderResult> {
  return captureQueryReads(ctx, ctx.request.headers, () =>
    runLoadersInternal(route, ctx, true, true, NO_KEEP)
  );
}

export function runRouteLoaders(route: ResolvedRoute, ctx: Context): Promise<LoaderResult> {
  return hasMixedLoaderModes(route) ? runMixedLoaders(route, ctx) : runLoaders(route, ctx);
}

export function runSegmentPublicLoaders(route: ResolvedRoute, ctx: Context): Promise<LoaderResult> {
  return captureQueryReads(ctx, undefined, () =>
    runLoadersInternal(route, ctx, false, true, NO_KEEP)
  );
}
