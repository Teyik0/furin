import { currentInstance, type FurinInstance, instanceSlot } from "../instance.ts";
import type { AdapterCapabilities } from "../internal.ts";

/** Caching headers of a public page response: its document or its navigation data. */
export interface PageCacheHeaders {
  "cache-control": string;
  "cdn-cache-control"?: string;
}

const platformCacheSlot = instanceSlot<{ platform: boolean }>(() => ({ platform: false }));

/** Records who caches the public pages of `instance`: Furin, or the platform it deploys to. */
export function bindPublicCache(
  instance: FurinInstance,
  publicCache: AdapterCapabilities["publicCache"] | undefined
): void {
  platformCacheSlot(instance).platform = publicCache === "platform";
}

export const SSG_CACHE_HEADERS: PageCacheHeaders = {
  "cache-control": "public, max-age=0, must-revalidate, s-maxage=31536000",
};

/**
 * Headers of an ISR response. Chromium applies `stale-while-revalidate` to
 * `fetch()`: the browser would show navigation data an invalidation already
 * dropped, out of reach of any purge. It is for shared caches only, so it goes
 * in `CDN-Cache-Control` (RFC 9213). A platform cache, such as Vercel's,
 * strips it from `Cache-Control` before the browser. With `expire`, the
 * stale window ends when the entry, `ageSeconds` old, reaches `expire`: a
 * shared cache then waits for a new render, as Furin does.
 */
export function isrCacheHeaders(
  isFresh: boolean,
  revalidate: number,
  expire: number | undefined,
  ageSeconds: number
): PageCacheHeaders {
  const freshWindow = isFresh ? revalidate : 0;
  const sharedMaxAge =
    expire === undefined
      ? freshWindow
      : Math.max(0, Math.min(freshWindow, Math.floor(expire - ageSeconds)));
  const staleWindow =
    expire === undefined ? revalidate : Math.max(0, Math.floor(expire - ageSeconds - sharedMaxAge));
  if (platformCacheSlot(currentInstance()).platform) {
    return {
      "cache-control": `public, max-age=0, s-maxage=${sharedMaxAge}, stale-while-revalidate=${staleWindow}`,
    };
  }
  return {
    "cache-control": `public, max-age=0, must-revalidate, s-maxage=${sharedMaxAge}`,
    "cdn-cache-control": `public, max-age=${sharedMaxAge}, stale-while-revalidate=${staleWindow}`,
  };
}
