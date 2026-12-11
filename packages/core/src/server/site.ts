import { AsyncLocalStorage } from "node:async_hooks";
import { type FurinInstance, instanceSlot, scopedInstance } from "./instance.ts";

/** `furin({ site })`: the site a request's `Host` serves. */
export type FurinSiteOption = (host: string) => string;

const siteSlot = instanceSlot<{ site: FurinSiteOption | undefined }>(() => ({ site: undefined }));
const siteStorage = new AsyncLocalStorage<string | undefined>();

export function bindSite(instance: FurinInstance, site: FurinSiteOption | undefined): void {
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
  return siteStorage.run(site?.(new URL(request.url).host), fn);
}

/** Site of the request in scope; renders started by it (ISR revalidation) keep it. */
export function currentSite(): string | undefined {
  return siteStorage.getStore();
}

/** The `site` field of a loader context: absent without `furin({ site })`. */
export function siteField(): { site?: string } {
  const site = currentSite();
  return site === undefined ? {} : { site };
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
