import { getLogger } from "../context-logger.ts";
import type { FurinInstance } from "../instance.ts";
import type { PageCacheAdapter, PageCacheIdentity, PageCacheLease } from "./page-cache.ts";
import { getPageCacheAdapter } from "./page-cache-state.ts";
import { getCache, runtimeCacheScope } from "./runtime-cache.ts";

// JSON values a mount resolves per request, such as its live locales. They live where its
// pages do: in the shared page cache when the application has one, so that a `revalidateTag()`
// on any replica reaches them, in the runtime cache (the platform's on Vercel) otherwise.

/** A running `resolve()`, shared by the requests of its key until it settles. */
interface Resolution {
  /** Set by an expiry of one of its tags: its value is already stale, never cached. */
  expired: boolean;
  readonly promise: Promise<unknown>;
  readonly tags: readonly string[];
}

export interface TaggedValue<Value> {
  readonly key: string;
  readonly resolve: () => Promise<Value>;
  readonly tags: readonly string[];
}

const pending = new Map<string, Resolution>();
const runtimeCache = getCache({ namespace: "furin-tagged-value" });
/** Longest a replica may keep the others from storing the value it resolves. */
const LEASE_MS = 30_000;

/** Values are wrapped: a `null` one is cached too, not a miss. */
interface Stored {
  value: unknown;
}

interface ValueStore {
  /** Resolves the value, then stores it unless one of its tags expired meanwhile. */
  fill: (resolve: () => Promise<Stored>, isExpired: () => boolean) => Promise<Stored>;
  read: () => Promise<Stored | null>;
}

function runtimeStore(key: string, tags: readonly string[]): ValueStore {
  return {
    async fill(resolve, isExpired) {
      const stored = await resolve();
      if (!isExpired()) {
        await runtimeCache.set(key, stored, { tags: [...tags] });
      }
      return stored;
    },
    read: () => runtimeCache.get(key) as Promise<Stored | null>,
  };
}

function sharedStore(pageCache: PageCacheAdapter, identity: PageCacheIdentity): ValueStore {
  const orNull = async <T>(operation: Promise<T>): Promise<T | null> => {
    try {
      return await operation;
    } catch {
      getLogger().warn("Shared page cache failed; resolving site data and locales uncached");
      return null;
    }
  };
  const store = (lease: PageCacheLease, stored: Stored) =>
    pageCache.commit({
      entry: { cachedAt: Date.now(), payload: JSON.stringify(stored), revalidate: null },
      identity,
      lease,
    });
  return {
    async fill(resolve) {
      // Without the lease, another replica is resolving the value and stores it.
      const lease = await orNull(pageCache.acquire({ identity, leaseMs: LEASE_MS }));
      if (lease === null) {
        return resolve();
      }
      let committed = false;
      try {
        const stored = await resolve();
        committed = (await orNull(store(lease, stored))) !== null;
        return stored;
      } finally {
        if (!committed) {
          await orNull(pageCache.release({ identity, lease }));
        }
      }
    },
    async read() {
      const entry = await orNull(pageCache.read(identity));
      return entry === null ? null : (JSON.parse(entry.payload) as Stored);
    },
  };
}

/** The value of `key` for a mount, cached under `tags` until `expireTaggedValues()` of one. */
export async function cachedTaggedValue<Value>(
  instance: FurinInstance,
  { key: name, resolve, tags }: TaggedValue<Value>
): Promise<Value> {
  // The pagesDir keeps apart applications mounted on the same prefix.
  const key = `${runtimeCacheScope() ?? ""}:${instance.pagesDir}:${instance.prefix || "/"}:${name}`;
  // A development build has no ID: a shared store would keep its values across edits.
  const pageCache = instance.development ? undefined : getPageCacheAdapter(instance);
  const store =
    pageCache === undefined
      ? runtimeStore(key, tags)
      : sharedStore(pageCache, {
          buildId: instance.buildId,
          key,
          // No revalidation period: only its tags expire it.
          mode: "ssg",
          path: "/",
          scope: instance.prefix,
          tags,
        });
  const cached = await store.read();
  if (cached !== null) {
    return cached.value as Value;
  }
  const running = pending.get(key);
  if (running) {
    return running.promise as Promise<Value>;
  }
  const promise = store
    .fill(
      async () => ({ value: await resolve() }),
      () => resolution.expired
    )
    .then(({ value }) => value as Value)
    .finally(() => {
      if (pending.get(key) === resolution) {
        pending.delete(key);
      }
    });
  const resolution: Resolution = { expired: false, promise, tags };
  pending.set(key, resolution);
  return promise;
}

/**
 * Drops the values cached under one of `tags`, and keeps the ones being resolved from being
 * cached. Those of a shared page cache expire with its pages, by the same tag invalidation.
 */
export async function expireTaggedValues(tags: readonly string[]): Promise<void> {
  for (const [key, resolution] of pending) {
    if (resolution.tags.some((tag) => tags.includes(tag))) {
      resolution.expired = true;
      pending.delete(key);
    }
  }
  await runtimeCache.expireTag([...tags]);
}
