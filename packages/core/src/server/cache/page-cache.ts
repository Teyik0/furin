export type PageCacheMode = "isr" | "ppr" | "ssg";

const TRAILING_SLASHES = /\/+$/;

export interface PageCacheIdentity {
  buildId: string;
  key: string;
  mode: PageCacheMode;
  path: string;
  scope: string;
  tags: readonly string[];
}

export interface PageCacheEntry {
  cachedAt: number;
  payload: string;
  revalidate: number | null;
}

export interface PageCacheLease {
  expiresAt: number;
  fence: number;
  id: string;
  revision: string;
}

export type PageCacheInvalidation =
  | {
      kind: "path";
      path: string;
      scope: string;
      type: "layout" | "page";
    }
  | {
      kind: "tags";
      scope: string;
      tags: readonly string[];
    };

export interface PageCacheInvalidationResult {
  invalidated: boolean;
  paths: readonly string[];
}

export interface PageCacheAdapter {
  acquire: (input: {
    identity: PageCacheIdentity;
    leaseMs: number;
  }) => Promise<PageCacheLease | null>;
  /**
   * `identity.tags` may hold more tags than at `acquire`: the ones the render
   * discovered. Index the entry under all of them, and answer `superseded`
   * when one of the added tags was invalidated after `acquire`.
   */
  commit: (input: {
    entry: PageCacheEntry;
    identity: PageCacheIdentity;
    lease: PageCacheLease;
  }) => Promise<"stored" | "superseded">;
  invalidate: (input: PageCacheInvalidation) => Promise<PageCacheInvalidationResult>;
  read: (identity: PageCacheIdentity) => Promise<PageCacheEntry | null>;
  release: (input: { identity: PageCacheIdentity; lease: PageCacheLease }) => Promise<void>;
}

/** Polls until the store holds an entry for `identity`, one `accept` takes when given. */
export async function waitForPageCacheEntry(
  adapter: PageCacheAdapter,
  identity: PageCacheIdentity,
  timeoutMs: number,
  accept?: (entry: PageCacheEntry) => boolean
): Promise<PageCacheEntry | null> {
  const deadline = Date.now() + timeoutMs;
  // Every waiting request polls the shared store: back off from 10ms to 250ms.
  let delayMs = 10;
  while (Date.now() < deadline) {
    // biome-ignore lint/performance/noAwaitInLoops: bounded polling must observe the preceding read before retrying.
    await Bun.sleep(Math.min(delayMs, Math.max(deadline - Date.now(), 0)));
    delayMs = Math.min(delayMs * 2, 250);
    const entry = await adapter.read(identity);
    if (entry !== null && (accept === undefined || accept(entry))) {
      return entry;
    }
  }
  return null;
}

function identityMatchesPath(
  identity: PageCacheIdentity,
  input: Extract<PageCacheInvalidation, { kind: "path" }>
): boolean {
  if (identity.scope !== input.scope) {
    return false;
  }
  if (input.type === "page") {
    return identity.path === input.path;
  }
  return (
    input.path === "/" || identity.path === input.path || identity.path.startsWith(`${input.path}/`)
  );
}

function identityMatchesTags(
  identity: PageCacheIdentity,
  scope: string,
  tags: ReadonlySet<string>
): boolean {
  return identity.scope === scope && identity.tags.some((tag) => tags.has(tag));
}

interface StoredPageCacheEntry {
  entry: PageCacheEntry;
  identity: PageCacheIdentity;
}

interface ActivePageCacheLease {
  identity: PageCacheIdentity;
  lease: PageCacheLease;
}

interface LoggedPageCacheInvalidation {
  matches: (identity: PageCacheIdentity) => boolean;
  sequence: number;
}

function invalidateMatchingEntries(
  entries: Map<string, StoredPageCacheEntry>,
  leases: Map<string, ActivePageCacheLease>,
  matches: (identity: PageCacheIdentity) => boolean
): PageCacheInvalidationResult {
  const affectedPaths = new Set<string>();
  for (const [key, stored] of entries) {
    if (matches(stored.identity)) {
      affectedPaths.add(stored.identity.path);
      entries.delete(key);
    }
  }
  for (const active of leases.values()) {
    if (matches(active.identity)) {
      affectedPaths.add(active.identity.path);
    }
  }
  return { invalidated: affectedPaths.size > 0, paths: [...affectedPaths] };
}

/** Storage key shared by every page cache adapter for one cached page identity. */
export function pageCacheIdentityKey(identity: PageCacheIdentity): string {
  return JSON.stringify([identity.scope, identity.buildId, identity.mode, identity.key]);
}

/** Every layout path whose invalidation must reach `path`, root first. */
export function pageCacheLayoutPaths(path: string): string[] {
  if (path === "/") {
    return ["/"];
  }
  const segments = path.split("/").filter(Boolean);
  const paths = ["/"];
  let current = "";
  for (const segment of segments) {
    current += `/${segment}`;
    paths.push(current);
  }
  return paths;
}

/**
 * The identity a render commits under: its acquire-time identity plus the tags
 * the render discovered. Adapters index the entry under every tag and reject
 * the commit when a tag unknown at acquire was invalidated since then.
 */
export function withRenderedTags(
  identity: PageCacheIdentity,
  tags: readonly string[]
): PageCacheIdentity {
  return { ...identity, tags: [...new Set([...identity.tags, ...tags])] };
}

export function normalizePageCacheInvalidationPath(path: string): string {
  return path.length > 1 ? path.replace(TRAILING_SLASHES, "") : path;
}

export function createMemoryPageCache(): PageCacheAdapter {
  const maxEntries = 1000;
  const entries = new Map<string, StoredPageCacheEntry>();
  // Insertion order is acquire order, so the first lease is the oldest one.
  const leases = new Map<string, ActivePageCacheLease>();
  // Invalidations newer than the oldest active lease: a commit replays them against
  // its final identity, which also fences tags the render discovered after acquire.
  let log: LoggedPageCacheInvalidation[] = [];
  let sequence = 0;

  const forgetLease = (key: string): void => {
    leases.delete(key);
    const now = Date.now();
    for (const [oldestKey, oldest] of leases) {
      if (oldest.lease.expiresAt > now) {
        break;
      }
      leases.delete(oldestKey);
    }
    const oldest = leases.values().next().value;
    log = oldest === undefined ? [] : log.filter((entry) => entry.sequence > oldest.lease.fence);
  };

  const invalidate = (
    matches: (identity: PageCacheIdentity) => boolean
  ): Promise<PageCacheInvalidationResult> => {
    sequence += 1;
    if (leases.size > 0) {
      log.push({ matches, sequence });
    }
    return Promise.resolve(invalidateMatchingEntries(entries, leases, matches));
  };

  return {
    acquire({ identity, leaseMs }) {
      const key = pageCacheIdentityKey(identity);
      const now = Date.now();
      const active = leases.get(key);
      if (active !== undefined && active.lease.expiresAt > now) {
        return Promise.resolve(null);
      }
      if (active !== undefined) {
        forgetLease(key);
      }
      if (leases.size >= maxEntries) {
        for (const [leaseKey, candidate] of leases) {
          if (candidate.lease.expiresAt <= now) {
            forgetLease(leaseKey);
          }
        }
        if (leases.size >= maxEntries) {
          return Promise.resolve(null);
        }
      }
      sequence += 1;
      const lease: PageCacheLease = {
        expiresAt: now + leaseMs,
        fence: sequence,
        id: crypto.randomUUID(),
        revision: String(sequence),
      };
      leases.set(key, { identity, lease });
      return Promise.resolve(lease);
    },
    commit({ entry, identity, lease }) {
      const key = pageCacheIdentityKey(identity);
      const active = leases.get(key);
      if (active?.lease.id !== lease.id || active.lease.fence !== lease.fence) {
        return Promise.resolve("superseded");
      }
      const invalidated = log.some(
        (logged) => logged.sequence > lease.fence && logged.matches(identity)
      );
      forgetLease(key);
      if (lease.expiresAt <= Date.now() || invalidated) {
        return Promise.resolve("superseded");
      }
      entries.delete(key);
      entries.set(key, { entry, identity });
      if (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) {
          entries.delete(oldest);
        }
      }
      return Promise.resolve("stored");
    },
    invalidate(input) {
      if (input.kind === "path") {
        const normalizedInput = { ...input, path: normalizePageCacheInvalidationPath(input.path) };
        return invalidate((identity) => identityMatchesPath(identity, normalizedInput));
      }
      const tags = new Set(input.tags);
      return invalidate((identity) => identityMatchesTags(identity, input.scope, tags));
    },
    read(identity) {
      const key = pageCacheIdentityKey(identity);
      const stored = entries.get(key);
      if (stored === undefined) {
        return Promise.resolve(null);
      }
      entries.delete(key);
      entries.set(key, stored);
      return Promise.resolve(stored.entry);
    },
    release({ identity, lease }) {
      const key = pageCacheIdentityKey(identity);
      if (leases.get(key)?.lease.id === lease.id) {
        forgetLease(key);
      }
      return Promise.resolve();
    },
  };
}
