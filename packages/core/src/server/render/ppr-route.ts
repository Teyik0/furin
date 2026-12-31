import type { Context } from "elysia";
import { physicalPath } from "../../shared/prefix.ts";
import type { SearchRouteMetadata } from "../../shared/search-params.ts";
import {
  autoInvalidateRegistry,
  getAutoInvalidateRegistry,
  withPendingTags,
} from "../auto-invalidate/registry.ts";
import { pendingISRRevalidations } from "../cache/isr.ts";
import {
  type PageCacheAdapter,
  type PageCacheIdentity,
  type PageCacheLease,
  waitForPageCacheEntry,
  withRenderedTags,
} from "../cache/page-cache.ts";
import { getPageCacheAdapter } from "../cache/page-cache-state.ts";
import { registerCacheInvalidator } from "../cache/registry.ts";
import {
  type Cache,
  canonicalCacheRequest,
  createRouteCache,
  type RevalidateType,
} from "../cache/route-cache.ts";
import { getCache, hasExternalRuntimeCache, runtimeCacheScope } from "../cache/runtime-cache.ts";
import { getLogger } from "../context-logger.ts";
import { isExternalPrerenderRequest } from "../external-prerender.ts";
import { allStateBuckets, currentInstance, type FurinInstance } from "../instance.ts";
import {
  resolveDocumentExpire,
  resolveDocumentMode,
  resolveDocumentRevalidate,
} from "../router/patterns.ts";
import type { ResolvedRoute, RootLayout } from "../router/types.ts";
import { useRequestCspNonce } from "../security/csp.ts";
import { siteCacheKey, siteSuffix } from "../site.ts";
import { resolvePath } from "./assemble.ts";
import { isISRExpired } from "./isr-shared-cache.ts";
import {
  hasMixedLoaderModes,
  type LoaderResult,
  runPublicLoaders,
  runSegmentPublicLoaders,
} from "./loaders.ts";
import {
  isPprArtifact,
  type PprArtifact,
  type PprResult,
  pprPublicResult,
  prerenderPprDocument,
  resumePprDocument,
} from "./ppr-document.ts";
import { getPprResumeState, pprPrerenderResponse } from "./ppr-request.ts";
import { renderSSR } from "./ssr.ts";

interface CachedPprRoute {
  artifact: PprArtifact;
  revalidate: number;
}

interface PprRouteState {
  cache: Cache<CachedPprRoute>;
  unregisterInvalidator: () => void;
}

const MAX_PPR_ROUTE_CACHE_SIZE = 1000;

const pprRouteStateKey = Symbol("furin-ppr-route-cache");

function pathFromPprCacheKey(key: string): string | null {
  const separator = key.indexOf(":");
  if (separator === -1) {
    return null;
  }
  return new URL(key.slice(separator + 1), "http://furin.local").pathname;
}

/** The registry path of a shell: its path and its `#site`, which keep one owner per site. */
function registryPathFromPprCacheKey(key: string): string | null {
  const path = pathFromPprCacheKey(key);
  return path === null ? null : `${path}${siteSuffix(key)}`;
}

function hasPprEntryForPath(cache: Cache<CachedPprRoute>, path: string): boolean {
  for (const key of cache.keys()) {
    if (registryPathFromPprCacheKey(key) === path) {
      return true;
    }
  }
  return false;
}

function createPprRouteState(instance: FurinInstance): PprRouteState {
  const registry = getAutoInvalidateRegistry(instance);
  let cache: Cache<CachedPprRoute>;
  cache = createRouteCache<CachedPprRoute>({
    maxSize: MAX_PPR_ROUTE_CACHE_SIZE,
    name: "render:ppr-public-shell",
    onDelete: (key) => {
      const path = registryPathFromPprCacheKey(key);
      if (path === null || hasPprEntryForPath(cache, path)) {
        return;
      }
      registry.unregisterPath(path, "render:ppr-public-shell");
    },
    pathFromKey: pathFromPprCacheKey,
  });

  return {
    cache,
    unregisterInvalidator: registerCacheInvalidator(cache, instance),
  };
}

function getPprRouteState(instance: FurinInstance): PprRouteState {
  const existing = instance.state.get(pprRouteStateKey) as PprRouteState | undefined;
  if (existing !== undefined) {
    return existing;
  }

  const state = createPprRouteState(instance);
  instance.state.set(pprRouteStateKey, state);
  return state;
}

function getPprRoutes(): Cache<CachedPprRoute> {
  return getPprRouteState(currentInstance()).cache;
}

const runtimePprCache = getCache({ namespace: "furin-ppr-v2" });

async function readPprArtifact(key: string, buildId: string): Promise<PprArtifact | undefined> {
  try {
    const stored = await runtimePprCache.get(key);
    if (typeof stored !== "string") {
      return;
    }
    const artifact = await parseSharedPprArtifact(stored, buildId);
    if (artifact === undefined) {
      throw new Error("Invalid PPR artifact");
    }
    return artifact;
  } catch {
    getLogger().warn("PPR runtime cache read failed; rendering fresh public data");
  }
}

function revalidatePprArtifact(
  cache: Cache<CachedPprRoute>,
  key: string,
  cached: CachedPprRoute,
  render: () => Promise<PprResult>
): void {
  const pending = pendingISRRevalidations();
  const pendingKey = `ppr:${key}`;
  if (pending.has(pendingKey)) {
    return;
  }
  const refresh = render()
    .then((result) => {
      if (cache.get(key) !== cached) {
        return;
      }
      if (isPprArtifact(result)) {
        cache.set(key, { ...cached, artifact: result });
      } else if (result.type === "not-found") {
        // The page is gone: its shell is no longer served.
        cache.delete(key);
      }
    })
    .catch(() => {
      /* Retain the previous coherent shell after a failed regeneration. */
    })
    .finally(() => pending.delete(pendingKey));
  pending.set(pendingKey, refresh);
}

async function writePprArtifact(
  key: string,
  result: PprResult,
  tagPath: string,
  ttl: number | undefined
): Promise<void> {
  if (!isPprArtifact(result)) {
    return;
  }
  try {
    await runtimePprCache.set(key, JSON.stringify(result), {
      tags: [tagPath, ...(result.tags ?? [])],
      ttl,
    });
  } catch {
    getLogger().warn("PPR runtime cache write failed; serving the fresh result");
  }
}

async function parseSharedPprArtifact(
  payload: string,
  buildId: string
): Promise<PprArtifact | undefined> {
  const artifact: unknown = JSON.parse(payload);
  if (!isPprArtifact(artifact) || artifact.state.buildId !== buildId) {
    return;
  }
  return { ...artifact, publicResult: await pprPublicResult(artifact.state) };
}

interface SharedPprInput {
  buildId: string;
  cacheKey: string;
  ctx: Context;
  pageCache: PageCacheAdapter;
  resolvedPath: string;
  root: RootLayout;
  route: ResolvedRoute;
  searchRoutes: SearchRouteMetadata[] | undefined;
}

async function renderSharedPpr(
  input: SharedPprInput,
  identity: PageCacheIdentity,
  lease: PageCacheLease | null,
  revalidate: number,
  /** A regeneration: a 404 drops the shell it regenerated. */
  regenerating: boolean
): Promise<PprResult> {
  try {
    const result = await prerenderPprDocument(
      input.route,
      input.ctx,
      input.root,
      input.buildId,
      input.searchRoutes,
      undefined,
      undefined
    );
    if (lease === null) {
      return result;
    }
    if (!isPprArtifact(result)) {
      // While its lease holds, no newer render stored a shell this 404 would drop.
      if (regenerating && result.type === "not-found" && lease.expiresAt > Date.now()) {
        // The page is gone: its shell is no longer served.
        await input.pageCache.invalidate({
          kind: "path",
          path: identity.path,
          scope: identity.scope,
          type: "page",
        });
      }
      return result;
    }
    try {
      await input.pageCache.commit({
        entry: {
          cachedAt: result.cachedAt,
          payload: JSON.stringify(result),
          revalidate: resolveDocumentMode(input.route) === "isr" ? revalidate : null,
        },
        identity: withRenderedTags(identity, result.tags ?? []),
        lease,
      });
    } catch {
      getLogger().warn("PPR shared page cache write failed; serving fresh public data");
    }
    return result;
  } finally {
    if (lease !== null) {
      try {
        await input.pageCache.release({ identity, lease });
      } catch {
        getLogger().warn("PPR shared page cache lease release failed");
      }
    }
  }
}

function revalidateSharedPpr(
  input: SharedPprInput,
  identity: PageCacheIdentity,
  lease: PageCacheLease,
  revalidate: number
): void {
  const pending = pendingISRRevalidations();
  const pendingKey = `ppr-shared:${input.cacheKey}`;
  const refresh = renderSharedPpr(input, identity, lease, revalidate, true)
    .then(() => undefined)
    .catch(() => {
      getLogger().warn("PPR shared page cache background regeneration failed");
    })
    .finally(() => pending.delete(pendingKey));
  pending.set(pendingKey, refresh);
}

interface SharedPprLookup {
  artifact: PprArtifact | undefined;
  available: boolean;
}

async function lookupSharedPpr(
  input: SharedPprInput,
  identity: PageCacheIdentity
): Promise<SharedPprLookup> {
  try {
    const cached = await input.pageCache.read(identity);
    return {
      artifact:
        cached === null ? undefined : await parseSharedPprArtifact(cached.payload, input.buildId),
      available: true,
    };
  } catch {
    getLogger().warn("PPR shared page cache read failed; rendering fresh public data");
    return { artifact: undefined, available: false };
  }
}

function renderFreshPpr(input: SharedPprInput): Promise<PprResult> {
  return prerenderPprDocument(
    input.route,
    input.ctx,
    input.root,
    input.buildId,
    input.searchRoutes,
    undefined,
    undefined
  );
}

/** Past `expire`, a shell renders again before the response, as a miss. */
function unexpiredArtifact(
  artifact: PprArtifact | undefined,
  expire: number | undefined
): PprArtifact | undefined {
  return artifact === undefined || isISRExpired(artifact.cachedAt, expire) ? undefined : artifact;
}

async function getSharedPprArtifact(input: SharedPprInput): Promise<PprResult> {
  const { prefix } = currentInstance();
  const identity: PageCacheIdentity = {
    buildId: input.buildId,
    key: input.cacheKey,
    mode: "ppr",
    path: input.resolvedPath,
    scope: prefix,
    tags: [
      ...new Set([
        ...(input.route.tags ?? []),
        ...getAutoInvalidateRegistry().tagsForPath(
          input.cacheKey.slice(input.cacheKey.indexOf(":") + 1)
        ),
      ]),
    ],
  };
  const revalidate = resolveDocumentRevalidate(input.route) ?? 60;
  const expire = resolveDocumentExpire(input.route);
  const lookup = await lookupSharedPpr(input, identity);
  if (!lookup.available) {
    return renderFreshPpr(input);
  }
  const cachedArtifact = unexpiredArtifact(lookup.artifact, expire);
  if (
    cachedArtifact !== undefined &&
    (resolveDocumentMode(input.route) !== "isr" ||
      Date.now() - cachedArtifact.cachedAt < revalidate * 1000)
  ) {
    return cachedArtifact;
  }

  let lease: PageCacheLease | null;
  try {
    lease = await input.pageCache.acquire({ identity, leaseMs: 30_000 });
  } catch {
    getLogger().warn("PPR shared page cache lease failed");
    if (cachedArtifact !== undefined) {
      return cachedArtifact;
    }
    return renderFreshPpr(input);
  }
  if (cachedArtifact !== undefined) {
    if (lease !== null) {
      revalidateSharedPpr(input, identity, lease, revalidate);
    }
    return cachedArtifact;
  }
  if (lease === null) {
    try {
      const concurrent = await waitForPageCacheEntry(
        input.pageCache,
        identity,
        2000,
        (entry) => !isISRExpired(entry.cachedAt, expire)
      );
      if (concurrent !== null) {
        const artifact = await parseSharedPprArtifact(concurrent.payload, input.buildId);
        if (artifact !== undefined) {
          return artifact;
        }
      }
    } catch {
      getLogger().warn("PPR shared page cache wait failed; rendering fresh public data");
    }
  }
  return renderSharedPpr(input, identity, lease, revalidate, false);
}

async function getPprArtifact(
  route: ResolvedRoute,
  requestCtx: Context,
  root: RootLayout,
  buildId: string,
  searchRoutes: SearchRouteMetadata[] | undefined
): Promise<PprResult> {
  const resolvedPath = resolvePath(route.pattern, requestCtx.params ?? {});
  const documentMode = resolveDocumentMode(route);
  // Every shell, a platform prerender's included, renders the canonical query:
  // its holes resume with what the shell recorded, so it must not carry query
  // values another URL sharing the key did not send.
  const shell = canonicalCacheRequest(route, resolvedPath, requestCtx);
  const { ctx } = shell;
  const cacheKey = `${documentMode}:${shell.cacheKey}`;
  const externalPrerender = isExternalPrerenderRequest(requestCtx.request);
  const pageCache = externalPrerender ? undefined : getPageCacheAdapter();
  if (pageCache !== undefined) {
    return getSharedPprArtifact({
      buildId,
      cacheKey,
      ctx,
      pageCache,
      resolvedPath,
      root,
      route,
      searchRoutes,
    });
  }
  if (hasExternalRuntimeCache()) {
    const { prefix } = currentInstance();
    const key = JSON.stringify([runtimeCacheScope(), buildId, prefix, cacheKey]);
    const stored = externalPrerender ? undefined : await readPprArtifact(key, buildId);
    if (stored !== undefined) {
      return stored;
    }
    const result = await prerenderPprDocument(
      route,
      ctx,
      root,
      buildId,
      searchRoutes,
      undefined,
      undefined
    );
    await writePprArtifact(
      key,
      result,
      physicalPath(prefix, resolvedPath),
      documentMode === "isr" ? (resolveDocumentRevalidate(route) ?? 60) : undefined
    );
    return result;
  }
  const pprRoutes = getPprRoutes();
  const cached = externalPrerender ? undefined : pprRoutes.get(cacheKey);
  if (
    cached?.artifact.state.buildId !== buildId ||
    isISRExpired(cached.artifact.cachedAt, resolveDocumentExpire(route))
  ) {
    const generation = pprRoutes.captureGeneration(cacheKey);
    try {
      const taggedPath = siteCacheKey(resolvedPath);
      return await withPendingTags(taggedPath, route.tags, async () => {
        const result = await prerenderPprDocument(
          route,
          ctx,
          root,
          buildId,
          searchRoutes,
          undefined,
          undefined
        );
        if (isPprArtifact(result) && generation.valid) {
          pprRoutes.set(cacheKey, {
            artifact: result,
            revalidate: resolveDocumentRevalidate(route) ?? 60,
          });
          autoInvalidateRegistry.registerLoaderTags(
            taggedPath,
            result.tags,
            "render:ppr-public-shell"
          );
        }
        return result;
      });
    } finally {
      pprRoutes.releaseGeneration(cacheKey, generation);
    }
  }

  if (documentMode !== "isr" || Date.now() - cached.artifact.cachedAt < cached.revalidate * 1000) {
    return cached.artifact;
  }
  revalidatePprArtifact(pprRoutes, cacheKey, cached, () =>
    prerenderPprDocument(route, ctx, root, buildId, searchRoutes, undefined, undefined)
  );
  return cached.artifact;
}

/**
 * Where a PPR request's public shell comes from: the page cache, or a
 * prerender on every request (development) from the public loader result the
 * runtime supplies, `undefined` letting the prerender run the public loaders.
 */
export type PprShell =
  | { type: "cached" }
  | { publicResult: LoaderResult | undefined; type: "fresh" };

function getPprShell(
  route: ResolvedRoute,
  requestCtx: Context,
  root: RootLayout,
  buildId: string,
  searchRoutes: SearchRouteMetadata[] | undefined,
  source: PprShell
): Promise<PprResult> {
  if (source.type === "cached") {
    return getPprArtifact(route, requestCtx, root, buildId, searchRoutes);
  }
  const resolvedPath = resolvePath(route.pattern, requestCtx.params ?? {});
  const { ctx } = canonicalCacheRequest(route, resolvedPath, requestCtx);
  return prerenderPprDocument(
    route,
    ctx,
    root,
    buildId,
    searchRoutes,
    undefined,
    source.publicResult
  );
}

export async function runPprPublicLoaders(
  route: ResolvedRoute,
  ctx: Context,
  buildId: string,
  root: RootLayout | undefined,
  searchRoutes: SearchRouteMetadata[] | undefined,
  source: PprShell
): Promise<LoaderResult> {
  if (root === undefined) {
    return hasMixedLoaderModes(route)
      ? runSegmentPublicLoaders(route, ctx)
      : runPublicLoaders(route, ctx);
  }
  const result = await getPprShell(route, ctx, root, buildId, searchRoutes, source);
  if (!isPprArtifact(result)) {
    return result;
  }
  return result.publicResult ?? pprPublicResult(result.state);
}

export async function renderPprRoute(
  route: ResolvedRoute,
  ctx: Context,
  root: RootLayout,
  buildId: string,
  searchRoutes: SearchRouteMetadata[] | undefined,
  source: PprShell
): Promise<Response> {
  const state = getPprResumeState(ctx.request);
  if (state !== undefined) {
    return resumePprDocument(route, ctx, root, { html: "", state }, searchRoutes);
  }
  // Build requests must produce a PPR artifact; cached shells cannot contain a live nonce.
  if (!isExternalPrerenderRequest(ctx.request) && useRequestCspNonce(ctx.request) !== undefined) {
    return renderSSR(route, ctx, root, undefined, searchRoutes);
  }
  const result = await getPprShell(route, ctx, root, buildId, searchRoutes, source);
  if (!isPprArtifact(result)) {
    return renderSSR(route, ctx, root, result, searchRoutes);
  }
  if (isExternalPrerenderRequest(ctx.request)) {
    return pprPrerenderResponse(result);
  }
  return resumePprDocument(route, ctx, root, result, searchRoutes);
}

export function clearPprRouteCache(instance?: FurinInstance): void {
  const instances = instance === undefined ? allStateBuckets() : [instance];
  for (const target of instances) {
    const state = target.state.get(pprRouteStateKey) as PprRouteState | undefined;
    if (state === undefined) {
      continue;
    }
    state.cache.clear();
    state.unregisterInvalidator();
    target.state.delete(pprRouteStateKey);
  }
}

export function invalidatePprRoute(path: string, type: RevalidateType): boolean {
  let deleted = false;
  for (const instance of allStateBuckets()) {
    const state = instance.state.get(pprRouteStateKey) as PprRouteState | undefined;
    if (state === undefined) {
      continue;
    }
    deleted = state.cache.invalidatePath(path, type).deleted || deleted;
  }
  return deleted;
}
