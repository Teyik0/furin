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

/** A value resolved again, in the background, once it is `seconds` old. */
export interface TaggedValueRevalidation {
  /**
   * Runs instead of storing a value that differs from the one served: it
   * expires its tags, so whatever was built from the old one goes with it.
   */
  readonly changed: () => Promise<void>;
  readonly seconds: number;
}

export interface TaggedValue<Value> {
  readonly key: string;
  readonly resolve: () => Promise<Value>;
  /** Without it, only its tags expire the value. */
  readonly revalidate: TaggedValueRevalidation | undefined;
  readonly tags: readonly string[];
}

const pending = new Map<string, Resolution>();
/** Background resolutions of values already served, apart: no request waits for one. */
const refreshing = new Map<string, Resolution>();
/** When a value whose background resolution failed is tried again, by key. */
const retryAt = new Map<string, number>();
const runtimeCache = getCache({ namespace: "furin-tagged-value" });
/** Longest a replica may keep the others from storing the value it resolves. */
const LEASE_MS = 30_000;

/** Values are wrapped: a `null` one is cached too, not a miss. */
interface Stored {
  resolvedAt: number;
  value: unknown;
}

interface ValueStore {
  /** Resolves the value, then stores it unless one of its tags expired meanwhile. */
  fill: (resolve: () => Promise<Stored>, isExpired: () => boolean) => Promise<Stored>;
  read: () => Promise<Stored | null>;
  /**
   * `fill` for a value already served: `null`, and no resolution, while
   * another replica resolves it. `resolve` answers `null` to store nothing.
   * `replacedItself` says its tags were expired by `resolve` itself, to drop
   * what the old value built: that expiry does not keep the new one out.
   */
  refresh: (
    resolve: () => Promise<Stored | null>,
    isExpired: () => boolean,
    replacedItself: () => boolean
  ) => Promise<Stored | null>;
}

function runtimeStore(key: string, tags: readonly string[]): ValueStore {
  const fill = async <T extends Stored | null>(
    resolve: () => Promise<T>,
    isExpired: () => boolean
  ) => {
    const stored = await resolve();
    if (stored !== null && !isExpired()) {
      await runtimeCache.set(key, stored, { tags: [...tags] });
    }
    return stored;
  };
  return {
    fill,
    read: () => runtimeCache.get(key) as Promise<Stored | null>,
    refresh: fill,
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
  const underLease = async <T extends Stored | null>(
    lease: PageCacheLease,
    resolve: () => Promise<T>
  ): Promise<T> => {
    let committed = false;
    try {
      const stored = await resolve();
      committed = stored !== null && (await orNull(store(lease, stored))) !== null;
      return stored;
    } finally {
      if (!committed) {
        await orNull(pageCache.release({ identity, lease }));
      }
    }
  };
  const acquire = () => orNull(pageCache.acquire({ identity, leaseMs: LEASE_MS }));
  return {
    async fill(resolve) {
      // Without the lease, another replica is resolving the value and stores it.
      const lease = await acquire();
      return lease === null ? resolve() : underLease(lease, resolve);
    },
    async read() {
      const entry = await orNull(pageCache.read(identity));
      return entry === null ? null : (JSON.parse(entry.payload) as Stored);
    },
    async refresh(resolve, _isExpired, replacedItself) {
      const lease = await acquire();
      if (lease === null) {
        return null;
      }
      let outcome: Awaited<ReturnType<typeof store>> | null = null;
      try {
        const stored = await resolve();
        if (stored === null) {
          return null;
        }
        outcome = await orNull(store(lease, stored));
        // Expiring the old value's tags took the lease with it: store under a new one.
        if (outcome === "superseded" && replacedItself()) {
          const renewed = await acquire();
          if (renewed !== null && (await orNull(store(renewed, stored))) === null) {
            await orNull(pageCache.release({ identity, lease: renewed }));
          }
        }
        return stored;
      } finally {
        if (outcome === null) {
          await orNull(pageCache.release({ identity, lease }));
        }
      }
    },
  };
}

/**
 * Resolves a value served past its revalidation period again, in the
 * background, once at a time: a failure keeps the one served, tried again a
 * period later.
 */
function revalidateInBackground<Value>(
  key: string,
  store: ValueStore,
  served: Stored,
  { resolve, revalidate, tags }: TaggedValue<Value> & { revalidate: TaggedValueRevalidation }
): void {
  if (refreshing.has(key) || (retryAt.get(key) ?? 0) > Date.now()) {
    return;
  }
  /** Set once the value read differs: `changed()` then expires this resolution too. */
  let replaced: { readonly value: unknown } | undefined;
  const announced = Promise.withResolvers<unknown>();
  const promise = store
    .refresh(
      async () => {
        const value = await resolve();
        if (resolution.expired) {
          return null;
        }
        if (JSON.stringify(value) !== JSON.stringify(served.value)) {
          replaced = { value };
          const changed = revalidate.changed();
          // A request that misses meanwhile waits for this value rather than read it again.
          const joined: Resolution = { expired: false, promise: announced.promise, tags };
          pending.set(key, joined);
          announced.promise.finally(() => {
            if (pending.get(key) === joined) {
              pending.delete(key);
            }
          });
          await changed;
        }
        return { resolvedAt: Date.now(), value };
      },
      // Only an expiry from elsewhere, during `resolve()`, keeps it from being stored.
      () => resolution.expired && replaced === undefined,
      () => replaced !== undefined
    )
    .then(
      () => {
        retryAt.delete(key);
      },
      (error: unknown) => {
        retryAt.set(key, Date.now() + revalidate.seconds * 1000);
        getLogger().warn(
          `Resolving ${JSON.stringify(key)} again failed; serving the value known: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    )
    .finally(() => {
      if (replaced !== undefined) {
        announced.resolve(replaced.value);
      }
      if (refreshing.get(key) === resolution) {
        refreshing.delete(key);
      }
    });
  const resolution: Resolution = { expired: false, promise, tags };
  refreshing.set(key, resolution);
}

/** The values being resolved again in the background, which the platform waits for like ISR regenerations. */
export function backgroundResolutions(): Promise<unknown>[] {
  return [...refreshing.values()].map(({ promise }) => promise);
}

/** The value of `key` for a mount, cached under `tags` until `expireTaggedValues()` of one. */
export async function cachedTaggedValue<Value>(
  instance: FurinInstance,
  taggedValue: TaggedValue<Value>
): Promise<Value> {
  const { key: name, resolve, revalidate, tags } = taggedValue;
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
    if (revalidate !== undefined && Date.now() - cached.resolvedAt >= revalidate.seconds * 1000) {
      revalidateInBackground(key, store, cached, { ...taggedValue, revalidate });
    }
    return cached.value as Value;
  }
  const running = pending.get(key);
  if (running) {
    return running.promise as Promise<Value>;
  }
  const promise = store
    .fill(
      async () => {
        const value = await resolve();
        // Its age counts from when it was read, however long that took.
        return { resolvedAt: Date.now(), value };
      },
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
  for (const resolutions of [pending, refreshing]) {
    for (const [key, resolution] of resolutions) {
      if (resolution.tags.some((tag) => tags.includes(tag))) {
        resolution.expired = true;
        resolutions.delete(key);
      }
    }
  }
  await runtimeCache.expireTag([...tags]);
}
