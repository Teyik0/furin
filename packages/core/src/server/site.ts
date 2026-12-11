import { AsyncLocalStorage } from "node:async_hooks";
import { getCache, runtimeCacheScope } from "./cache/runtime-cache.ts";
import { type FurinInstance, instanceSlot, scopedInstance } from "./instance.ts";

interface SiteKeyContext {
  readonly site: string;
}

/** `furin({ site })` with no data: the site of a request's `Host`. */
interface FurinSiteKeyOptions {
  readonly key: (host: string) => string;
  readonly resolve?: never;
  readonly tags?: never;
}

/** `furin({ site })` with data: the site of a request's `Host`, and what it resolves to. */
interface FurinSiteDataOptions {
  readonly key: (host: string) => string;
  /**
   * The data of a site, such as its shop, read by `i18n.resolve()` and every
   * loader as `siteData`. Resolved once per site and cached in the runtime
   * cache (the platform's on Vercel) under `tags`: it must be JSON.
   */
  readonly resolve: (context: SiteKeyContext) => Promise<unknown>;
  /**
   * Cache tags of a site's data, at least one. Every page of the site carries them too:
   * `revalidateTag()` of one resolves the data again and re-renders the
   * site's cached pages, which read it.
   */
  readonly tags: (context: SiteKeyContext) => readonly string[];
}

/** `furin({ site })`: register `typeof` it as `Register["site"]` to type `site` and `siteData`. */
export type FurinSiteOptions = FurinSiteKeyOptions | FurinSiteDataOptions;

interface SiteScope {
  /** The site's data, resolved on first read, once per request. */
  readonly data: (() => Promise<unknown>) | undefined;
  readonly key: string;
}

const siteSlot = instanceSlot<{ site: FurinSiteOptions | undefined }>(() => ({ site: undefined }));
const siteStorage = new AsyncLocalStorage<SiteScope | undefined>();
/** A running `resolve()`, shared by the requests of its site until it settles. */
interface Resolution {
  /** Set by an expiry of one of its tags: its data is already stale, never cached. */
  expired: boolean;
  readonly promise: Promise<unknown>;
  readonly tags: readonly string[];
}

const pending = new Map<string, Resolution>();
const RUNTIME_CACHE_NAMESPACE = "furin-site";

export function bindSite(instance: FurinInstance, site: FurinSiteOptions | undefined): void {
  siteSlot(instance).site = site;
}

export function hasSite(instance: FurinInstance): boolean {
  return siteSlot(instance).site !== undefined;
}

/**
 * Runs a request in the site of the mount that owns it, the most specific one
 * `enterRequestScope()` picked: an enclosing mount's site never reaches it,
 * and an owner without `site` clears it.
 */
export function runInRequestSite<T>(instance: FurinInstance, request: Request, fn: () => T): T {
  const { site } = siteSlot(instance);
  if (scopedInstance() !== instance || (site === undefined && currentSite() === undefined)) {
    return fn();
  }
  if (site === undefined) {
    return siteStorage.run(undefined, fn);
  }
  const key = site.key(new URL(request.url).host);
  const { resolve, tags } = site;
  let data: Promise<unknown> | undefined;
  const read =
    resolve === undefined
      ? undefined
      : () => {
          data ??= cachedSiteData(instance, key, resolve, tags);
          return data;
        };
  return siteStorage.run({ data: read, key }, fn);
}

/** Site of the request in scope; renders started by it (ISR revalidation) keep it. */
export function currentSite(): string | undefined {
  return siteStorage.getStore()?.key;
}

/** The `site` field of `i18n.origin` and `i18n.tags`: absent without `furin({ site })`. */
export function siteField(): { site?: string } {
  const site = currentSite();
  return site === undefined ? {} : { site };
}

export interface SiteFields {
  site?: string;
  siteData?: unknown;
}

/**
 * The `site` and `siteData` fields of a loader context and of `i18n.resolve()`:
 * absent without `furin({ site })`, `siteData` without its `resolve`. A
 * promise only when there is data to read, so loaders start at once otherwise.
 */
export function siteFields(): SiteFields | Promise<SiteFields> {
  const scope = siteStorage.getStore();
  if (scope === undefined) {
    return {};
  }
  return scope.data === undefined
    ? { site: scope.key }
    : scope.data().then((siteData) => ({ site: scope.key, siteData }));
}

async function cachedSiteData(
  instance: FurinInstance,
  site: string,
  resolve: FurinSiteDataOptions["resolve"],
  tags: FurinSiteDataOptions["tags"]
): Promise<unknown> {
  const cache = getCache({ namespace: RUNTIME_CACHE_NAMESPACE });
  // The pagesDir keeps apart applications mounted on the same prefix.
  const key = `${runtimeCacheScope() ?? ""}:${instance.pagesDir}:${instance.prefix || "/"}#${encodeURIComponent(site)}`;
  // Wrapped: a site whose data is `null` is cached too, not a miss.
  const cached = (await cache.get(key)) as { data: unknown } | null;
  if (cached !== null) {
    return cached.data;
  }
  const running = pending.get(key);
  if (running) {
    return running.promise;
  }
  const siteTags = tags({ site });
  if (siteTags.length === 0) {
    throw new Error(
      `[furin] site.tags returned no cache tag for ${JSON.stringify(site)}: revalidateTag() of one is how its data refreshes.`
    );
  }
  const resolution: Resolution = {
    expired: false,
    promise: resolve({ site })
      .then(async (data) => {
        if (!resolution.expired) {
          await cache.set(key, { data }, { tags: [...siteTags] });
        }
        return data;
      })
      .finally(() => {
        if (pending.get(key) === resolution) {
          pending.delete(key);
        }
      }),
    tags: siteTags,
  };
  pending.set(key, resolution);
  return resolution.promise;
}

/** `revalidateTag()`: drops the site data of the `instances` cached under one of `tags`. */
export async function expireSiteData(
  instances: readonly FurinInstance[],
  tags: readonly string[]
): Promise<void> {
  // A site's tags are only known per request: any tag may be one of them.
  if (tags.length > 0 && instances.some(hasSiteData)) {
    for (const [key, resolution] of pending) {
      if (resolution.tags.some((tag) => tags.includes(tag))) {
        resolution.expired = true;
        pending.delete(key);
      }
    }
    await getCache({ namespace: RUNTIME_CACHE_NAMESPACE }).expireTag([...tags]);
  }
}

/** Whether `revalidateTag()` may drop site data of `instance`: its tags are known per request only. */
export function hasSiteData(instance: FurinInstance): boolean {
  return siteSlot(instance).site?.tags !== undefined;
}

/** The data tags of the site in scope, which whatever reads its data carries. */
export function siteDataTags(instance: FurinInstance): readonly string[] {
  const tags = siteSlot(instance).site?.tags;
  const site = currentSite();
  return tags === undefined || site === undefined ? [] : tags({ site });
}

/** A page route with the data tags of the site in scope: every page may read its data. */
export function withSiteTags<Route extends { tags?: string[] | undefined }>(
  instance: FurinInstance,
  route: Route
): Route {
  const tags = siteDataTags(instance);
  return tags.length === 0
    ? route
    : { ...route, tags: [...new Set([...(route.tags ?? []), ...tags])] };
}

/**
 * A cache key of the site in scope. A fragment never reaches a server, so the
 * key cannot collide with a path or a query, and still parses as a URL.
 */
export function siteCacheKey(key: string): string {
  const site = currentSite();
  return site === undefined ? key : `${key}#${encodeURIComponent(site)}`;
}

/** The `#site` that ends a cache key, empty without one. */
export function siteSuffix(key: string): string {
  const start = key.lastIndexOf("#");
  return start === -1 ? "" : key.slice(start);
}
