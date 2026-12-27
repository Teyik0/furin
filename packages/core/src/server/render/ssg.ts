// biome-ignore-all lint/performance/noAwaitInLoops: SSG rendering writes route outputs in a deterministic sequence
import type { Context } from "elysia";
import type { SearchRouteMetadata } from "../../shared/search-params.ts";
import { queryFromTag } from "../../shared/sync-query.ts";
import { getAutoInvalidateRegistry, withPendingTags } from "../auto-invalidate/registry.ts";
import type { SsgCacheEntry } from "../cache/isr-ssg.ts";
import {
  type PageCacheAdapter,
  type PageCacheIdentity,
  type PageCacheLease,
  pageCacheIdentityKey,
  waitForPageCacheEntry,
  withRenderedTags,
} from "../cache/page-cache.ts";
import { getPageCacheAdapter } from "../cache/page-cache-state.ts";
import { runningRender, trackRender } from "../cache/single-flight.ts";
import { getSSGCache, setSSGCache, ssgRouteCache } from "../cache/ssg.ts";
import { createLogger, getLogger } from "../context-logger.ts";
import { currentInstance } from "../instance.ts";
import { buildRouteMatcher, resolveDocumentMode } from "../router/patterns.ts";
import type { ResolvedRoute, RootLayout } from "../router/types.ts";
import { siteCacheKey } from "../site.ts";
import { withSpan } from "../tracing.ts";
import { resolvePath } from "./assemble.ts";
import { renderForPath } from "./buffered-render.ts";
import { hasStaticParams, renderStaticPaths } from "./static-params.ts";

export async function prerenderRoute(
  route: ResolvedRoute,
  params: Record<string, string>,
  root: RootLayout,
  origin: string,
  mode: "ssg" | "isr",
  basePath: string | undefined,
  searchRoutes: SearchRouteMetadata[] | undefined,
  requestContext?: Context
): Promise<SsgCacheEntry | Response> {
  const renderResult = await withSpan(
    `furin.render ${route.pattern}`,
    { "furin.mode": mode, "furin.route": route.pattern },
    () =>
      renderForPath(
        route,
        params,
        root,
        origin,
        mode,
        basePath,
        searchRoutes,
        undefined,
        requestContext
      )
  );
  if (renderResult instanceof Response) {
    return renderResult;
  }

  return {
    cachedAt: Date.now(),
    html: renderResult.html,
    ndjson: renderResult.ndjson,
    status: renderResult.status,
    tags: [...(route.tags ?? []), ...(renderResult.queryTags ?? [])],
  };
}

async function prerenderLocalSSG(
  route: ResolvedRoute,
  params: Record<string, string>,
  root: RootLayout,
  origin: string,
  basePath?: string,
  searchRoutes?: SearchRouteMetadata[]
): Promise<RuntimeSsgResult> {
  const key = siteCacheKey(resolvePath(route.pattern, params));

  const cached = getSSGCache(key);
  if (cached) {
    if (cached.tags === route.tags) {
      return { cacheStored: true, entry: cached };
    }
    const taggedEntry: SsgCacheEntry = {
      ...cached,
      tags: [
        ...(route.tags ?? []),
        ...(cached.tags ?? []).filter((tag) => queryFromTag(tag) !== undefined),
      ],
    };
    setSSGCache(key, taggedEntry);
    return { cacheStored: true, entry: taggedEntry };
  }

  const cache = ssgRouteCache();
  const generation = cache.captureGeneration(key);
  try {
    return await withPendingTags(key, route.tags, async () => {
      const entry = await prerenderRoute(
        route,
        params,
        root,
        origin,
        "ssg",
        basePath,
        searchRoutes
      );
      if (entry instanceof Response || entry.status !== 200 || !generation.valid) {
        return { cacheStored: false, entry };
      }
      setSSGCache(key, entry);
      return { cacheStored: true, entry };
    });
  } finally {
    cache.releaseGeneration(key, generation);
  }
}

export async function prerenderSSG(
  route: ResolvedRoute,
  params: Record<string, string>,
  root: RootLayout,
  origin: string,
  basePath?: string,
  searchRoutes?: SearchRouteMetadata[]
): Promise<SsgCacheEntry | Response> {
  const { entry } = await prerenderLocalSSG(route, params, root, origin, basePath, searchRoutes);
  if (!(entry instanceof Response) && entry.status >= 500) {
    throw new Error(
      `[furin] Failed to prerender SSG route "${route.pattern}" (HTTP ${entry.status}).`
    );
  }
  return entry;
}

export interface RuntimeSsgResult {
  cacheStored: boolean;
  entry: SsgCacheEntry | Response;
}

function parseSharedSsgEntry(payload: string): SsgCacheEntry | undefined {
  const value: unknown = JSON.parse(payload);
  if (
    typeof value !== "object" ||
    value === null ||
    !("cachedAt" in value) ||
    typeof value.cachedAt !== "number" ||
    !("html" in value) ||
    typeof value.html !== "string" ||
    !("ndjson" in value) ||
    typeof value.ndjson !== "string" ||
    !("status" in value) ||
    typeof value.status !== "number" ||
    ("tags" in value &&
      value.tags !== undefined &&
      (!Array.isArray(value.tags) || value.tags.some((tag) => typeof tag !== "string")))
  ) {
    return;
  }
  return value as SsgCacheEntry;
}

interface SharedSsgInput {
  identity: PageCacheIdentity;
  pageCache: PageCacheAdapter;
  renderFresh: () => Promise<SsgCacheEntry | Response>;
}

async function renderAndStoreSharedSsg(
  input: SharedSsgInput,
  lease: PageCacheLease | null
): Promise<RuntimeSsgResult> {
  try {
    const entry = await input.renderFresh();
    if (entry instanceof Response || entry.status !== 200 || lease === null) {
      return { cacheStored: false, entry };
    }
    let cacheStored = false;
    try {
      cacheStored =
        (await input.pageCache.commit({
          entry: { cachedAt: entry.cachedAt, payload: JSON.stringify(entry), revalidate: null },
          identity: withRenderedTags(input.identity, entry.tags ?? []),
          lease,
        })) === "stored";
    } catch {
      getLogger().warn("SSG shared page cache write failed; serving fresh with no-store");
    }
    return { cacheStored, entry };
  } finally {
    if (lease !== null) {
      try {
        await input.pageCache.release({ identity: input.identity, lease });
      } catch {
        getLogger().warn("SSG shared page cache lease release failed");
      }
    }
  }
}

async function resolveSharedSsg(input: SharedSsgInput): Promise<RuntimeSsgResult> {
  try {
    const cached = await input.pageCache.read(input.identity);
    if (cached !== null) {
      const entry = parseSharedSsgEntry(cached.payload);
      if (entry !== undefined) {
        return { cacheStored: true, entry };
      }
    }
  } catch {
    getLogger().warn("SSG shared page cache read failed; rendering fresh with no-store");
    return { cacheStored: false, entry: await input.renderFresh() };
  }

  let lease: PageCacheLease | null;
  try {
    lease = await input.pageCache.acquire({ identity: input.identity, leaseMs: 30_000 });
  } catch {
    getLogger().warn("SSG shared page cache lease failed; rendering fresh with no-store");
    return { cacheStored: false, entry: await input.renderFresh() };
  }
  if (lease === null) {
    try {
      const concurrent = await waitForPageCacheEntry(input.pageCache, input.identity, 2000);
      if (concurrent !== null) {
        const entry = parseSharedSsgEntry(concurrent.payload);
        if (entry !== undefined) {
          return { cacheStored: true, entry };
        }
      }
    } catch {
      getLogger().warn("SSG shared page cache wait failed; rendering fresh with no-store");
    }
  }
  return renderAndStoreSharedSsg(input, lease);
}

export async function prerenderRuntimeSSG(
  route: ResolvedRoute,
  params: Record<string, string>,
  root: RootLayout,
  origin: string,
  buildId: string,
  searchRoutes: SearchRouteMetadata[] | undefined
): Promise<RuntimeSsgResult> {
  const pageCache = getPageCacheAdapter();
  const resolvedPath = resolvePath(route.pattern, params);
  const identity: PageCacheIdentity = {
    buildId,
    key: siteCacheKey(resolvedPath),
    mode: "ssg",
    path: resolvedPath,
    scope: currentInstance().prefix,
    tags: [
      ...new Set([
        ...(route.tags ?? []),
        ...getAutoInvalidateRegistry().tagsForPath(siteCacheKey(resolvedPath)),
      ]),
    ],
  };
  const renderFresh = () =>
    prerenderRoute(route, params, root, origin, "ssg", undefined, searchRoutes);
  const resolve = () =>
    pageCache === undefined
      ? prerenderLocalSSG(route, params, root, origin, undefined, searchRoutes)
      : resolveSharedSsg({ identity, pageCache, renderFresh });
  const renderKey = pageCacheIdentityKey(identity);
  const leader = runningRender(renderKey);
  if (leader === undefined) {
    return await trackRender(renderKey, resolve());
  }
  // Another request of this process is rendering this page: resolve from what it stored.
  await leader.catch(() => undefined);
  return await resolve();
}

/**
 * Emits a single structured error log for an SSG warm-up/prerender failure.
 * Centralises the repeated `createLogger → set → error → emit` dance so every
 * failure path stays consistent.
 */
interface SsgFailureLog {
  action: "prerender_failed" | "warmup_failed";
  render: "ssg";
  route: string;
}

function logSsgError(furin: SsgFailureLog, error: unknown): void {
  const logger = createLogger({});
  logger.set({ furin });
  logger.error(error instanceof Error ? error : new Error(String(error)));
  logger.emit();
}

/**
 * Pre-renders all SSG routes that declare `staticParams` and populates the
 * in-memory cache before the first real request arrives. A path that another
 * route owns (e.g. `/blog/new` next to `/blog/:slug`) is left to that route.
 */
export async function warmSSGCache(
  routes: ResolvedRoute[],
  root: RootLayout,
  origin: string,
  searchRoutes?: SearchRouteMetadata[]
): Promise<void> {
  const targets = routes.filter((r) => resolveDocumentMode(r) === "ssg" && hasStaticParams(r));
  const warmupLogger = createLogger({});
  warmupLogger.set({
    furin: {
      action: "warmup",
      render: "ssg",
      routes: targets.length,
    },
  });
  warmupLogger.emit();

  const { paramsFailures } = await renderStaticPaths(
    targets,
    buildRouteMatcher(routes),
    origin,
    async (route, { params }) => {
      try {
        await prerenderRuntimeSSG(
          route,
          params,
          root,
          origin,
          currentInstance().buildId,
          searchRoutes
        );
      } catch (err) {
        logSsgError({ action: "prerender_failed", render: "ssg", route: route.pattern }, err);
      }
    }
  );
  for (const { error, route } of paramsFailures) {
    logSsgError({ action: "warmup_failed", render: "ssg", route: route.pattern }, error);
  }
}
