import { getISRCache } from "../cache/isr.ts";
import type { ISRCacheEntry } from "../cache/isr-ssg.ts";
import type {
  PageCacheAdapter,
  PageCacheEntry,
  PageCacheIdentity,
  PageCacheLease,
} from "../cache/page-cache.ts";
import { waitForPageCacheEntry } from "../cache/page-cache.ts";
import { getLogger } from "../context-logger.ts";

export interface SharedPageCacheContext {
  adapter: PageCacheAdapter;
  identity: PageCacheIdentity;
}

/** Shared page cache payload: the document and its navigation data, rendered together. */
export function serializeISRPayload(entry: ISRCacheEntry): string {
  return JSON.stringify({ html: entry.html, ndjson: entry.ndjson, tags: entry.tags });
}

function toISRCacheEntry(entry: PageCacheEntry, revalidate: number): ISRCacheEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(entry.payload);
  } catch {
    return;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("html" in value) ||
    typeof value.html !== "string" ||
    !("ndjson" in value) ||
    typeof value.ndjson !== "string"
  ) {
    return;
  }
  const tags =
    "tags" in value &&
    Array.isArray(value.tags) &&
    value.tags.every((tag): tag is string => typeof tag === "string")
      ? value.tags
      : undefined;
  return {
    generatedAt: entry.cachedAt,
    html: value.html,
    ndjson: value.ndjson,
    revalidate: entry.revalidate ?? revalidate,
    tags,
  };
}

/** Whether an ISR entry rendered at `generatedAt` is past `expire` seconds and must not be served. */
export function isISRExpired(generatedAt: number, expire: number | undefined): boolean {
  return expire !== undefined && Date.now() - generatedAt >= expire * 1000;
}

interface ISRCacheLookup {
  cached: ISRCacheEntry | undefined;
  sharedAvailable: boolean;
}

export async function lookupISRCache(
  pageCache: PageCacheAdapter | undefined,
  identity: PageCacheIdentity,
  cacheKey: string,
  externalPrerender: boolean,
  revalidate: number
): Promise<ISRCacheLookup> {
  if (pageCache === undefined) {
    return {
      cached: externalPrerender ? undefined : getISRCache(cacheKey),
      sharedAvailable: false,
    };
  }
  try {
    const entry = await pageCache.read(identity);
    return {
      cached: entry === null ? undefined : toISRCacheEntry(entry, revalidate),
      sharedAvailable: true,
    };
  } catch {
    getLogger().warn("ISR shared page cache read failed; rendering fresh with no-store");
    return { cached: undefined, sharedAvailable: false };
  }
}

interface ISRLeaseResult {
  lease: PageCacheLease | null;
  sharedAvailable: boolean;
}

const SHARED_ISR_LEASE_MS = 30_000;
/** First wait for another replica's entry; each next one doubles, up to the longest. */
const SHARED_ISR_FIRST_WAIT_MS = 250;
const SHARED_ISR_LONGEST_WAIT_MS = 2000;

export async function acquireISRLease(
  pageCache: PageCacheAdapter,
  identity: PageCacheIdentity
): Promise<ISRLeaseResult> {
  try {
    return {
      lease: await pageCache.acquire({ identity, leaseMs: SHARED_ISR_LEASE_MS }),
      sharedAvailable: true,
    };
  } catch {
    getLogger().warn("ISR shared page cache lease failed; rendering fresh with no-store");
    return { lease: null, sharedAvailable: false };
  }
}

/**
 * Waits for the entry another replica is rendering, or until it gives up
 * storing one. An entry past `expire` is the one being replaced: it is skipped.
 */
export async function waitForConcurrentISR(
  pageCache: PageCacheAdapter,
  identity: PageCacheIdentity,
  revalidate: number,
  expire: number | undefined
): Promise<ISRCacheEntry | undefined> {
  const deadline = Date.now() + SHARED_ISR_LEASE_MS;
  for (
    let waitMs = SHARED_ISR_FIRST_WAIT_MS;
    Date.now() < deadline;
    waitMs = Math.min(waitMs * 2, SHARED_ISR_LONGEST_WAIT_MS)
  ) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: each wait depends on the state the previous one left.
      const entry = await waitForPageCacheEntry(
        pageCache,
        identity,
        Math.min(waitMs, deadline - Date.now()),
        (stored) => !isISRExpired(stored.cachedAt, expire)
      );
      if (entry !== null) {
        return toISRCacheEntry(entry, revalidate);
      }
    } catch {
      getLogger().warn("ISR shared page cache wait failed; rendering fresh with no-store");
      return;
    }
    const { lease, sharedAvailable } = await acquireISRLease(pageCache, identity);
    if (lease !== null) {
      // The other replica ended without an entry, as a page no cache stores does: holding
      // the lease here would make every waiting replica render such a page in turn.
      await releaseISRLease(pageCache, identity, lease);
    }
    if (lease !== null || !sharedAvailable) {
      return;
    }
  }
}

export async function releaseISRLease(
  pageCache: PageCacheAdapter,
  identity: PageCacheIdentity,
  lease: PageCacheLease
): Promise<void> {
  try {
    await pageCache.release({ identity, lease });
  } catch {
    getLogger().warn("ISR shared page cache lease release failed");
  }
}
