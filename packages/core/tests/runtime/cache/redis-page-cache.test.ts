import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { RedisClient } from "bun";
import { type PageCacheIdentity, withRenderedTags } from "../../../src/server/cache/page-cache.ts";
import { redisPageCache } from "../../../src/server/cache/redis/index.ts";

describe("Redis page cache validation", () => {
  test("rejects an empty namespace", () => {
    const client = new RedisClient("redis://127.0.0.1:1");
    expect(() => redisPageCache({ client, namespace: "" })).toThrow(
      "[furin-page-cache-redis] namespace must not be empty."
    );
    client.close();
  });

  test("rejects an invalid retention window", () => {
    const client = new RedisClient("redis://127.0.0.1:1");
    expect(() => redisPageCache({ client, namespace: "test", retentionMs: 0 })).toThrow(
      "[furin-page-cache-redis] retentionMs must be a positive safe integer."
    );
    client.close();
  });
});

test("reconnects a Redis client that stopped reconnecting on its own", async () => {
  let connects = 0;
  // Bun's client fails every command once it reaches `maxRetries`, until `connect()` is called.
  const client = {
    connect: () => {
      connects += 1;
      return Promise.reject(new Error("Connection refused"));
    },
    connected: false,
    send: () => Promise.reject(new Error("Connection has failed")),
  } as unknown as RedisClient;
  const cache = redisPageCache({ client, namespace: "reconnect" });
  const identity: PageCacheIdentity = {
    buildId: "build-a",
    key: "/posts",
    mode: "isr",
    path: "/posts",
    scope: "",
    tags: [],
  };

  await expect(cache.read(identity)).rejects.toThrow("Connection has failed");
  expect(connects).toBe(1);
});

const redisUrl = process.env.FURIN_PAGE_CACHE_REDIS_URL;
const describeWithRedis = redisUrl === undefined ? describe.skip : describe;

describeWithRedis("Redis page cache", () => {
  const client = new RedisClient(redisUrl as string);
  const cache = redisPageCache({ client, namespace: "page-cache-conformance" });
  const identity: PageCacheIdentity = {
    buildId: "build-a",
    key: "/posts?category=frameworks",
    mode: "isr",
    path: "/posts",
    scope: "shop",
    tags: ["posts"],
  };

  async function makeLeaseLookLikeOlderReplica(): Promise<void> {
    const keys = await client.send("KEYS", ["furin:page:{page-cache-conformance}:lease:*"]);
    if (!Array.isArray(keys) || keys.length !== 1 || typeof keys[0] !== "string") {
      throw new Error("Expected one lease key");
    }
    const raw = await client.send("GET", [keys[0]]);
    if (typeof raw !== "string") {
      throw new Error("Expected a lease document");
    }
    const document = JSON.parse(raw) as { indexMember?: string; tagLeaseKeys?: string[] };
    if (document.indexMember) {
      const indexes = await client.send("KEYS", ["furin:page:{page-cache-conformance}:leases:*"]);
      if (!Array.isArray(indexes) || indexes.length !== 1 || typeof indexes[0] !== "string") {
        throw new Error("Expected one lease index");
      }
      await client.send("ZREM", [indexes[0], document.indexMember]);
      const member = document.indexMember;
      await Promise.all(
        (document.tagLeaseKeys ?? []).map((key) => client.send("ZREM", [key, member]))
      );
    }
    document.indexMember = undefined;
    document.tagLeaseKeys = undefined;
    await client.send("SET", [keys[0], JSON.stringify(document), "PX", "30000"]);
  }

  beforeEach(async () => {
    const keys = await client.send("KEYS", ["furin:page:{page-cache-conformance}:*"]);
    if (Array.isArray(keys) && keys.length > 0) {
      await client.send("DEL", keys as string[]);
    }
  });

  afterAll(() => {
    client.close();
  });

  test("indexes active leases by tag and removes them on release", async () => {
    const lease = await cache.acquire({ identity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected a lease");
    }
    const indexes = await client.send("KEYS", ["furin:page:{page-cache-conformance}:tag-leases:*"]);
    if (!Array.isArray(indexes) || indexes.length !== 1 || typeof indexes[0] !== "string") {
      throw new Error("Expected one tag lease index");
    }
    const [tagIndex] = indexes;
    expect(await client.send("ZCARD", [tagIndex])).toBe(1);
    expect(
      await cache.invalidate({ kind: "tags", scope: "shop", tags: ["posts", "posts"] })
    ).toEqual({ invalidated: true, paths: ["/posts"] });
    await cache.release({ identity, lease });
    expect(await client.send("ZCARD", [tagIndex])).toBe(0);
  });

  test("rejects a stale commit after path invalidation", async () => {
    const lease = await cache.acquire({ identity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the render lease");
    }
    expect(
      await cache.invalidate({ kind: "path", path: "/posts", scope: "shop", type: "page" })
    ).toEqual({ invalidated: true, paths: ["/posts"] });

    expect(
      await cache.commit({
        entry: { cachedAt: Date.now(), payload: "<html>stale</html>", revalidate: 60 },
        identity,
        lease,
      })
    ).toBe("superseded");
    expect(await cache.read(identity)).toBeNull();
  });

  test.each(["stored", "superseded"] as const)(
    "cleans tag lease indexes after a %s commit",
    async (result) => {
      const tagged = { ...identity, tags: ["posts", "news"] };
      const lease = await cache.acquire({ identity: tagged, leaseMs: 30_000 });
      if (lease === null) {
        throw new Error("Expected a lease");
      }
      await cache.acquire({
        identity: { ...identity, key: "/other", path: "/other", tags: ["other"] },
        leaseMs: 30_000,
      });
      if (result === "superseded") {
        expect(await cache.invalidate({ kind: "tags", scope: "shop", tags: tagged.tags })).toEqual({
          invalidated: true,
          paths: ["/posts"],
        });
      }
      expect(
        await cache.commit({
          entry: { cachedAt: Date.now(), payload: "ok", revalidate: 60 },
          identity: tagged,
          lease,
        })
      ).toBe(result);
      const indexes = await client.send("KEYS", [
        "furin:page:{page-cache-conformance}:tag-leases:*",
      ]);
      expect(indexes).toHaveLength(1);
      expect(await cache.invalidate({ kind: "tags", scope: "shop", tags: ["other"] })).toEqual({
        invalidated: true,
        paths: ["/other"],
      });
    }
  );

  test("reports a tag-invalidated render started on another replica", async () => {
    const otherClient = new RedisClient(redisUrl as string);
    const otherCache = redisPageCache({ client: otherClient, namespace: "page-cache-conformance" });
    try {
      const lease = await cache.acquire({ identity, leaseMs: 30_000 });
      if (lease === null) {
        throw new Error("Expected the render lease");
      }

      expect(await otherCache.invalidate({ kind: "tags", scope: "shop", tags: ["posts"] })).toEqual(
        { invalidated: true, paths: ["/posts"] }
      );
      expect(
        await cache.commit({
          entry: { cachedAt: Date.now(), payload: "stale", revalidate: 60 },
          identity,
          lease,
        })
      ).toBe("superseded");
      expect(await otherCache.read(identity)).toBeNull();
    } finally {
      otherClient.close();
    }
  });

  test("keeps concurrent replica commits and path invalidations consistent", async () => {
    const otherClient = new RedisClient(redisUrl as string);
    const otherCache = redisPageCache({ client: otherClient, namespace: "page-cache-conformance" });
    try {
      const lease = await cache.acquire({ identity, leaseMs: 30_000 });
      if (lease === null) {
        throw new Error("Expected a render lease");
      }
      const [commit, invalidation] = await Promise.all([
        cache.commit({
          entry: { cachedAt: 1, payload: "stale", revalidate: 60 },
          identity,
          lease,
        }),
        otherCache.invalidate({ kind: "path", path: "/posts", scope: "shop", type: "page" }),
      ]);
      expect(["stored", "superseded"]).toContain(commit);
      expect(invalidation).toEqual({ invalidated: true, paths: ["/posts"] });
      expect(await cache.read(identity)).toBeNull();
      const freshLease = await otherCache.acquire({ identity, leaseMs: 30_000 });
      if (freshLease === null) {
        throw new Error("Expected a fresh render lease");
      }
      expect(
        await otherCache.commit({
          entry: { cachedAt: 2, payload: "fresh", revalidate: 60 },
          identity,
          lease: freshLease,
        })
      ).toBe("stored");
      expect((await cache.read(identity))?.payload).toBe("fresh");
    } finally {
      otherClient.close();
    }
  });

  test("shares entries and invalidates them by tag", async () => {
    const lease = await cache.acquire({ identity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the render lease");
    }
    const entry = {
      cachedAt: Date.now(),
      payload: "<html>fresh</html>",
      revalidate: 60,
    };

    expect(await cache.commit({ entry, identity, lease })).toBe("stored");
    expect(await cache.read(identity)).toEqual(entry);
    expect(await cache.invalidate({ kind: "tags", scope: "shop", tags: ["posts"] })).toEqual({
      invalidated: true,
      paths: ["/posts"],
    });
    expect(await cache.read(identity)).toBeNull();
  });

  test("a commit indexes the tags its render discovered", async () => {
    const lease = await cache.acquire({ identity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the render lease");
    }
    const entry = { cachedAt: 1, payload: "fresh", revalidate: 60 };
    expect(
      await cache.commit({ entry, identity: withRenderedTags(identity, ["query:cards"]), lease })
    ).toBe("stored");
    expect(await cache.read(identity)).toEqual(entry);

    expect(await cache.invalidate({ kind: "tags", scope: "shop", tags: ["query:cards"] })).toEqual({
      invalidated: true,
      paths: ["/posts"],
    });
    expect(await cache.read(identity)).toBeNull();
  });

  test("a discovered tag invalidated during the render supersedes the commit", async () => {
    const lease = await cache.acquire({ identity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the render lease");
    }
    await cache.invalidate({ kind: "tags", scope: "shop", tags: ["query:cards"] });

    expect(
      await cache.commit({
        entry: { cachedAt: 1, payload: "stale", revalidate: 60 },
        identity: withRenderedTags(identity, ["query:cards"]),
        lease,
      })
    ).toBe("superseded");
    expect(await cache.read(identity)).toBeNull();
  });

  test("path invalidation cost does not grow with unrelated entries", async () => {
    const post = (index: number): PageCacheIdentity => ({
      ...identity,
      key: `/posts/${index}`,
      path: `/posts/${index}`,
      tags: [],
    });
    for (let batch = 0; batch < 10_000; batch += 1000) {
      // biome-ignore lint/performance/noAwaitInLoops: bounded batches keep the client queue small.
      await Promise.all(
        Array.from({ length: 1000 }, async (_, offset) => {
          const lease = await cache.acquire({ identity: post(batch + offset), leaseMs: 30_000 });
          if (lease === null) {
            throw new Error("Expected the render lease");
          }
          await cache.commit({
            entry: { cachedAt: 1, payload: "post", revalidate: 60 },
            identity: post(batch + offset),
            lease,
          });
        })
      );
    }
    await cache.invalidate({ kind: "path", path: "/about", scope: "shop", type: "page" });
    const started = performance.now();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each invalidation is timed on its own.
      await cache.invalidate({ kind: "path", path: "/about", scope: "shop", type: "page" });
      await cache.invalidate({ kind: "path", path: "/about", scope: "shop", type: "layout" });
    }

    expect((performance.now() - started) / 20).toBeLessThan(20);
    expect(
      await cache.invalidate({ kind: "path", path: "/posts", scope: "shop", type: "layout" })
    ).toMatchObject({ invalidated: true });
    expect(await cache.read(post(42))).toBeNull();
  }, 30_000);

  test("allows only one replica to regenerate an entry", async () => {
    const first = await cache.acquire({ identity, leaseMs: 30_000 });
    const second = await cache.acquire({ identity, leaseMs: 30_000 });

    expect(first).not.toBeNull();
    expect(second).toBeNull();
    if (first !== null) {
      await cache.release({ identity, lease: first });
    }
    expect(await cache.acquire({ identity, leaseMs: 30_000 })).not.toBeNull();
  });

  test("releases a lease written by an older replica during a rolling deploy", async () => {
    const lease = await cache.acquire({ identity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the render lease");
    }
    await makeLeaseLookLikeOlderReplica();

    await cache.release({ identity, lease });

    expect(await cache.acquire({ identity, leaseMs: 30_000 })).not.toBeNull();
  });

  test("commits a lease written by an older replica during a rolling deploy", async () => {
    const lease = await cache.acquire({ identity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the render lease");
    }
    await makeLeaseLookLikeOlderReplica();

    expect(
      await cache.commit({
        entry: { cachedAt: Date.now(), payload: "legacy", revalidate: 60 },
        identity,
        lease,
      })
    ).toBe("stored");
  });

  test("supersedes an unindexed lease from an older replica after invalidation", async () => {
    const lease = await cache.acquire({ identity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the render lease");
    }
    await makeLeaseLookLikeOlderReplica();

    expect(
      await cache.invalidate({ kind: "path", path: "/posts", scope: "shop", type: "page" })
    ).toEqual({ invalidated: false, paths: [] });
    expect(
      await cache.commit({
        entry: { cachedAt: Date.now(), payload: "stale", revalidate: 60 },
        identity,
        lease,
      })
    ).toBe("superseded");
  });

  test("does not index a path when its render lease is abandoned", async () => {
    const abandonedIdentity: PageCacheIdentity = {
      ...identity,
      key: "/abandoned",
      path: "/abandoned",
    };
    const lease = await cache.acquire({ identity: abandonedIdentity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the render lease");
    }
    await cache.release({ identity: abandonedIdentity, lease });

    expect(await cache.invalidate({ kind: "tags", scope: "shop", tags: ["posts"] })).toEqual({
      invalidated: false,
      paths: [],
    });
    expect(
      await cache.invalidate({ kind: "path", path: "/abandoned", scope: "shop", type: "page" })
    ).toEqual({ invalidated: false, paths: [] });
  });

  test("normalizes trailing slashes for layout invalidation", async () => {
    const childIdentity: PageCacheIdentity = {
      ...identity,
      key: "/posts/one",
      path: "/posts/one",
    };
    const lease = await cache.acquire({ identity: childIdentity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the child render lease");
    }
    await cache.commit({
      entry: { cachedAt: 1, payload: "child", revalidate: 60 },
      identity: childIdentity,
      lease,
    });

    expect(
      await cache.invalidate({ kind: "path", path: "/posts/", scope: "shop", type: "layout" })
    ).toEqual({ invalidated: true, paths: ["/posts/one"] });
    expect(await cache.read(childIdentity)).toBeNull();
  });

  test("matches literal paths across JSON and glob characters in entries and leases", async () => {
    const path = '/文章,[draft]*?/"quoted"\\leaf';
    const targets = [path, `${path}/child`, `${path}-other`, "/unrelated"];
    const identities = targets.map((target) => ({ ...identity, key: target, path: target }));
    await Promise.all(
      identities.map(async (target) => {
        const lease = await cache.acquire({ identity: target, leaseMs: 30_000 });
        if (lease === null) {
          throw new Error("Expected a render lease");
        }
        expect(
          await cache.commit({
            entry: { cachedAt: 1, payload: target.path, revalidate: 60 },
            identity: target,
            lease,
          })
        ).toBe("stored");
      })
    );
    const activeIdentity = { ...identity, key: `${path}/active`, path: `${path}/active` };
    const activeLease = await cache.acquire({ identity: activeIdentity, leaseMs: 30_000 });
    expect(activeLease).not.toBeNull();
    expect(await cache.invalidate({ kind: "path", path, scope: "other", type: "layout" })).toEqual({
      invalidated: false,
      paths: [],
    });
    expect(await cache.invalidate({ kind: "path", path, scope: "shop", type: "page" })).toEqual({
      invalidated: true,
      paths: [path],
    });
    expect(await cache.read(identities[0] as PageCacheIdentity)).toBeNull();
    expect(await cache.read(identities[1] as PageCacheIdentity)).not.toBeNull();
    expect(
      await cache.invalidate({ kind: "path", path: `${path}/`, scope: "shop", type: "layout" })
    ).toEqual({ invalidated: true, paths: [`${path}/child`, `${path}/active`] });
    expect(await cache.read(identities[2] as PageCacheIdentity)).not.toBeNull();
    expect(await cache.read(identities[3] as PageCacheIdentity)).not.toBeNull();
    const rootInvalidation = await cache.invalidate({
      kind: "path",
      path: "/",
      scope: "shop",
      type: "layout",
    });
    expect(rootInvalidation.invalidated).toBe(true);
    expect(rootInvalidation.paths.toSorted()).toEqual(
      [`${path}-other`, "/unrelated", `${path}/active`].toSorted()
    );
  });

  test("expires entries and prunes their path and tag indexes", async () => {
    const expiring = redisPageCache({
      client,
      namespace: `page-cache-retention-${crypto.randomUUID()}`,
      retentionMs: 20,
    });
    const lease = await expiring.acquire({ identity, leaseMs: 30_000 });
    if (lease === null) {
      throw new Error("Expected the expiring render lease");
    }
    await expiring.commit({
      entry: { cachedAt: 1, payload: "expiring", revalidate: 60 },
      identity,
      lease,
    });

    await Bun.sleep(30);

    expect(await expiring.read(identity)).toBeNull();
    expect(await expiring.invalidate({ kind: "tags", scope: "shop", tags: ["posts"] })).toEqual({
      invalidated: false,
      paths: [],
    });
  });
});
