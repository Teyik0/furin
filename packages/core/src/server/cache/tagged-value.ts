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
/** Every background resolution until it settles, even once an expiry took it out of `refreshing`. */
const inFlight = new Set<Promise<void>>();
/** When a value whose background resolution failed is tried again, by key. */
const retryAt = new Map<string, number>();
/** The changed values stored whose old one could not expire its tags, by key: tried again with the next read. */
const unfinishedExpiry = new Set<string>();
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
   * `fill` for a value already served, which answers what it stored: `null`
   * when one of its tags expired during `resolve()`, here or on another
   * replica, and, without resolving, while another replica resolves it.
   */
  refresh: (resolve: () => Promise<Stored>, isExpired: () => boolean) => Promise<Stored | null>;
  /** Stores a value already resolved, unless `isExpired()`. */
  write: (stored: Stored, isExpired: () => boolean) => Promise<void>;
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
    async refresh(resolve, isExpired) {
      const stored = await fill(resolve, isExpired);
      return isExpired() ? null : stored;
    },
    async write(stored, isExpired) {
      if (!isExpired()) {
        await runtimeCache.set(key, stored, { tags: [...tags] });
      }
    },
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
    async refresh(resolve) {
      const lease = await acquire();
      if (lease === null) {
        return null;
      }
      let outcome: Awaited<ReturnType<typeof store>> | null = null;
      try {
        const stored = await resolve();
        // The lease's fence refuses it after an invalidation of its tags, from any replica.
        outcome = await orNull(store(lease, stored));
        return outcome === "stored" ? stored : null;
      } finally {
        if (outcome === null) {
          await orNull(pageCache.release({ identity, lease }));
        }
      }
    },
    async write(stored, isExpired) {
      const lease = await acquire();
      if (lease === null) {
        return;
      }
      if (isExpired() || (await orNull(store(lease, stored))) === null) {
        await orNull(pageCache.release({ identity, lease }));
      }
    },
  };
}

/**
 * Resolves a value served past its revalidation period again, in the
 * background, once at a time: a failure keeps the one served, tried again a
 * period later. A value that changed expires its tags, then is stored again:
 * no request resolves it in the meantime.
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
  /** The requests that miss while a changed value expires the old one wait for it. */
  const announced = Promise.withResolvers<unknown>();
  let replacement: { joined: Resolution; value: unknown } | undefined;
  const run = async (): Promise<void> => {
    const stored = await store.refresh(
      async () => {
        const value = await resolve();
        return { resolvedAt: Date.now(), value };
      },
      () => resolution.expired
    );
    if (
      stored === null ||
      (!unfinishedExpiry.has(key) && JSON.stringify(stored.value) === JSON.stringify(served.value))
    ) {
      return;
    }
    unfinishedExpiry.add(key);
    const changed = revalidate.changed();
    // Its own expiry ran in the synchronous part of `changed()`: only one from
    // elsewhere, which a value read before it must not outlive, marks `joined`.
    const joined: Resolution = { expired: false, promise: announced.promise, tags };
    replacement = { joined, value: stored.value };
    pending.set(key, joined);
    await changed;
    unfinishedExpiry.delete(key);
    await store.write({ resolvedAt: Date.now(), value: stored.value }, () => joined.expired);
  };
  const promise: Promise<void> = run()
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
      if (replacement !== undefined) {
        announced.resolve(replacement.value);
        if (pending.get(key) === replacement.joined) {
          pending.delete(key);
        }
      }
      if (refreshing.get(key) === resolution) {
        refreshing.delete(key);
      }
      inFlight.delete(promise);
    });
  const resolution: Resolution = { expired: false, promise, tags };
  refreshing.set(key, resolution);
  inFlight.add(promise);
}

/** The values being resolved again in the background, which the platform waits for like ISR regenerations. */
export function backgroundResolutions(): Promise<unknown>[] {
  return [...inFlight];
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
