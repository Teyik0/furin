import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
  __resetCacheState,
  _runWithRequestInvalidationScope,
  revalidatePath,
} from "../../../src/server/cache/index.ts";
import type { PageCacheAdapter } from "../../../src/server/cache/page-cache.ts";
import { setPageCacheAdapter } from "../../../src/server/cache/page-cache-state.ts";
import { defaultInstanceBucket } from "../../../src/server/instance.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import type {
  BeginMutationInput,
  BeginMutationResult,
  ChangePage,
  CompleteMutationInput,
  CompleteMutationResult,
  MutationLease,
  ReadChangesInput,
  SyncAdapter,
  SyncNotifier,
} from "../../../src/server/sync/adapter.ts";
import { furinSync } from "../../../src/server/sync/plugin.ts";
import { MAX_SYNC_REPLAY_RESPONSE_BYTES } from "../../../src/server/sync/response.ts";
import { migrateSqliteSync, sqliteSyncAdapter } from "../../../src/server/sync/sqlite/index.ts";
import {
  __resetSyncState,
  createSyncChangesPlugin,
  subscribeSyncCursor,
} from "../../../src/server/sync/stream.ts";
import { queryTag } from "../../../src/shared/sync-query.ts";

const originalDevMode = IS_DEV;
const syncDatabase = new Database(":memory:");
migrateSqliteSync(syncDatabase);
const syncListeners = new Set<(cursor: string) => void>();
const testNotifier: SyncNotifier = {
  publish(cursor) {
    for (const listener of syncListeners) {
      listener(cursor);
    }
    return Promise.resolve();
  },
  subscribe(listener) {
    syncListeners.add(listener);
    return Promise.resolve({
      unsubscribe() {
        syncListeners.delete(listener);
        return Promise.resolve();
      },
    });
  },
};
const testSync = {
  adapter: sqliteSyncAdapter({ database: syncDatabase, namespace: "sync-plugin-tests" }),
  notifier: testNotifier,
  principal: ({ request }: { request: Request }) => request.headers.get("x-user") ?? "principal",
};

function resetSyncTestState() {
  __resetCacheState();
  __resetSyncState();
}

test("furinSync uses the injected adapter for reservation and atomic completion", async () => {
  const completed: CompleteMutationInput[] = [];
  const lease: MutationLease = {
    id: "lease-1",
    key: "POST:/cards:injected",
    leaseMs: 30_000,
    principal: "principal",
  };
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: (_input: BeginMutationInput): Promise<BeginMutationResult> =>
      Promise.resolve({ kind: "execute", lease }),
    completeMutation: (input: CompleteMutationInput): Promise<CompleteMutationResult> => {
      completed.push(input);
      return Promise.resolve({ cursor: "1", kind: "committed" });
    },
    currentCursor: () => Promise.resolve("0"),
    readChanges: (_input: ReadChangesInput): Promise<ChangePage> =>
      Promise.resolve({ changes: [], cursor: "0", hasMore: false, reset: false }),
    renewMutation: () => Promise.resolve("renewed"),
    scope: "distributed",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.reject(new Error("notifier unavailable")),
    subscribe: () => Promise.reject(new Error("notifier unavailable")),
  };
  const app = new Elysia()
    .use(furinSync({ adapter, notifier, principal: () => "principal" }))
    .post("/cards", () => ({ ok: true }));

  const response = await app.handle(
    new Request("http://localhost/cards", {
      headers: { "Idempotency-Key": "injected" },
      method: "POST",
    })
  );

  expect(response.status).toBe(200);
  expect(completed).toHaveLength(1);
  expect(completed[0]?.lease).toEqual(lease);
});

test("furinSync durably preserves manual and declarative invalidations", async () => {
  resetSyncTestState();
  const completed: CompleteMutationInput[] = [];
  const lease: MutationLease = {
    id: "lease-combined-invalidations",
    key: "POST:/cards:combined-invalidations",
    leaseMs: 30_000,
    principal: "principal",
  };
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: () => Promise.resolve({ kind: "execute", lease }),
    completeMutation: (input) => {
      completed.push(input);
      return Promise.resolve({ cursor: "1", kind: "committed" });
    },
    currentCursor: () => Promise.resolve("0"),
    readChanges: () => Promise.resolve({ changes: [], cursor: "0", hasMore: false, reset: false }),
    renewMutation: () => Promise.resolve("renewed"),
    scope: "distributed",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };
  const app = new Elysia()
    .use(furinSync({ adapter, notifier, principal: () => "principal" }))
    .post("/cards", ({ invalidate }) => {
      invalidate({ path: "/declared", type: "layout" });
      revalidatePath("/manual", "page");
      revalidatePath("/declared", "layout");
      return { ok: true };
    });

  try {
    const response = await _runWithRequestInvalidationScope(() =>
      app.handle(
        new Request("http://localhost/cards", {
          headers: { "Idempotency-Key": "combined-invalidations" },
          method: "POST",
        })
      )
    );

    expect(response.headers.get("x-furin-revalidate")).toBe("/manual,/declared:layout");
    expect(completed[0]?.invalidations).toEqual([
      { kind: "path", path: "/declared", type: "layout" },
      { kind: "tags", tags: [queryTag({ id: "/cards", scope: {} })] },
      { kind: "path", path: "/manual", type: "page" },
    ]);
  } finally {
    resetSyncTestState();
  }
});

test("furinSync completes idempotency when cache invalidation is unavailable", async () => {
  resetSyncTestState();
  const unavailable = (): Promise<never> => Promise.reject(new Error("cache unavailable"));
  const pageCache: PageCacheAdapter = {
    acquire: unavailable,
    commit: unavailable,
    invalidate: unavailable,
    read: unavailable,
    release: unavailable,
  };
  setPageCacheAdapter(defaultInstanceBucket(), pageCache);
  let mutationCalls = 0;
  const app = new Elysia()
    .use(furinSync(testSync))
    .post("/invalidation-outage", ({ invalidate }) => {
      invalidate({ path: "/cards", type: "page" });
      mutationCalls += 1;
      return { mutationCalls };
    });
  const request = () =>
    app.handle(
      new Request("http://localhost/invalidation-outage", {
        headers: { "Idempotency-Key": "invalidation-outage" },
        method: "POST",
      })
    );

  try {
    expect(await (await request()).json()).toEqual({ mutationCalls: 1 });
    expect(await (await request()).json()).toEqual({ mutationCalls: 1 });
    expect(mutationCalls).toBe(1);
  } finally {
    resetSyncTestState();
  }
});

test("furinSync schedules the next lease renewal while the current renewal is pending", async () => {
  const renewal = Promise.withResolvers<"renewed">();
  const route = Promise.withResolvers<void>();
  let renewalCalls = 0;
  const lease: MutationLease = {
    id: "lease-1",
    key: "POST:/cards:slow-renewal",
    leaseMs: 30_000,
    principal: "principal",
  };
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: () => Promise.resolve({ kind: "execute", lease }),
    completeMutation: () => Promise.resolve({ cursor: undefined, kind: "committed" }),
    currentCursor: () => Promise.resolve("0"),
    readChanges: () => Promise.resolve({ changes: [], cursor: "0", hasMore: false, reset: false }),
    renewMutation: () => {
      renewalCalls += 1;
      return renewal.promise;
    },
    scope: "distributed",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };
  const app = new Elysia()
    .use(furinSync({ adapter, notifier, principal: () => "principal" }))
    .post("/cards", async () => {
      await route.promise;
      return { ok: true };
    });
  const originalSetTimeout = globalThis.setTimeout;
  const scheduled: Array<() => void> = [];
  const fakeSetTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const [callback, delay, ...callbackArgs] = args;
    if (delay !== 10_000) {
      return originalSetTimeout(...args);
    }
    if (typeof callback !== "function") {
      throw new Error("expected renewal timer callback");
    }
    scheduled.push(() => callback(...callbackArgs));
    return 1 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  let responsePromise: Promise<Response> | undefined;

  try {
    globalThis.setTimeout = fakeSetTimeout;
    responsePromise = app.handle(
      new Request("http://localhost/cards", {
        headers: { "Idempotency-Key": "slow-renewal" },
        method: "POST",
      })
    );
    for (let attempt = 0; attempt < 20 && scheduled.length === 0; attempt += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: wait for Elysia to enter the route handler.
      await Promise.resolve();
    }
    scheduled[0]?.();
    await Promise.resolve();

    expect(renewalCalls).toBe(1);
    expect(scheduled).toHaveLength(2);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    renewal.resolve("renewed");
    route.resolve();
    await responsePromise;
  }
});

test("furinSync direct handle completes inside bun:test", async () => {
  resetSyncTestState();
  try {
    const app = new Elysia().use(furinSync(testSync)).post("/cards", ({ invalidate }) => {
      invalidate({ path: "/board", type: "layout" });
      return { ok: true };
    });

    const response = await app.handle(
      new Request("http://localhost/cards", {
        headers: { "Idempotency-Key": "direct-handle" },
        method: "POST",
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-furin-revalidate")).toBe("/board:layout");
    expect(await response.json()).toEqual({ ok: true });
  } finally {
    resetSyncTestState();
  }
}, 1000);

test("furinSync bypasses reads and synchronizes mutations implicitly", async () => {
  resetSyncTestState();
  try {
    let mutationCalls = 0;
    const app = new Elysia()
      .use(furinSync(testSync))
      .get("/boards", () => [{ id: "board-1" }])
      .post("/boards", ({ invalidate }) => {
        invalidate({ path: "/board", type: "layout" });
        mutationCalls += 1;
        return { id: "board-1" };
      });

    let response = await app.handle(new Request("http://localhost/boards"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: "board-1" }]);

    // A key-less mutation still runs and invalidates; it is just not deduplicated.
    for (const _ of [1, 2]) {
      // biome-ignore lint/performance/noAwaitInLoops: each key-less request must complete in turn.
      response = await app.handle(new Request("http://localhost/boards", { method: "POST" }));
      expect(response.status).toBe(200);
      expect(response.headers.get("x-furin-revalidate")).toBe("/board:layout");
    }
    expect(mutationCalls).toBe(2);
  } finally {
    resetSyncTestState();
  }
});

test.each([
  ["an oversized key", "k".repeat(256)],
  ["a key with control characters", "card\tcreate"],
  ["a non-ASCII key", "carte-créée"],
])("furinSync rejects %s before reserving a mutation", async (_, key) => {
  resetSyncTestState();
  try {
    let calls = 0;
    const app = new Elysia().use(furinSync(testSync)).post("/cards", () => {
      calls += 1;
      return { calls };
    });
    const response = await app.handle(
      new Request("http://localhost/cards", {
        headers: { "Idempotency-Key": key },
        method: "POST",
      })
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toStartWith("application/problem+json");
    expect(await response.json()).toMatchObject({
      code: "FURIN_INVALID_IDEMPOTENCY_KEY",
      status: 400,
    });
    expect(calls).toBe(0);
  } finally {
    resetSyncTestState();
  }
});

test("furinSync accepts a 255-character printable Idempotency-Key", async () => {
  resetSyncTestState();
  try {
    const app = new Elysia().use(furinSync(testSync)).post("/cards", () => ({ created: true }));
    const response = await app.handle(
      new Request("http://localhost/cards", {
        headers: { "Idempotency-Key": `${"k".repeat(250)} ~!@#` },
        method: "POST",
      })
    );
    expect(response.status).toBe(200);
  } finally {
    resetSyncTestState();
  }
});

test("furinSync enforces idempotent mutation semantics directly", async () => {
  resetSyncTestState();
  try {
    let calls = 0;
    const syncApp = new Elysia()
      .use(furinSync(testSync))
      .post("/synced", () => {
        calls += 1;
        return { calls };
      })
      .post("/opted-out", { idempotent: false }, () => {
        calls += 1;
        return { calls };
      });

    let response = await syncApp.handle(new Request("http://localhost/synced", { method: "POST" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ calls: 1 });

    response = await syncApp.handle(new Request("http://localhost/opted-out", { method: "POST" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ calls: 2 });

    calls = 0;
    const replayApp = new Elysia().use(furinSync(testSync)).post("/cards", () => {
      calls += 1;
      return { calls };
    });
    const replayRequest = () =>
      replayApp.handle(
        new Request("http://localhost/cards", {
          body: JSON.stringify({ title: "First" }),
          headers: { "content-type": "application/json", "Idempotency-Key": "replay" },
          method: "POST",
        })
      );

    response = await replayRequest();
    expect(await response.json()).toEqual({ calls: 1 });
    response = await replayRequest();
    expect(await response.json()).toEqual({ calls: 1 });
    expect(calls).toBe(1);

    response = await replayApp.handle(
      new Request("http://localhost/cards", {
        body: JSON.stringify({ title: "Second" }),
        headers: { "content-type": "application/json", "Idempotency-Key": "replay" },
        method: "POST",
      })
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "FURIN_IDEMPOTENCY_MISMATCH" });

    calls = 0;
    const retryApp = new Elysia().use(furinSync(testSync)).post("/retry", ({ status }) => {
      calls += 1;
      return calls === 1 ? status("Service Unavailable", "retry") : { calls };
    });
    const retryRequest = () =>
      retryApp.handle(
        new Request("http://localhost/retry", {
          headers: { "Idempotency-Key": "retry" },
          method: "POST",
        })
      );
    expect((await retryRequest()).status).toBe(503);
    response = await retryRequest();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ calls: 2 });
  } finally {
    resetSyncTestState();
  }
});

test("furinSync scopes replay by the application principal and never replays cookies", async () => {
  resetSyncTestState();
  try {
    let calls = 0;
    const app = new Elysia()
      .use(
        furinSync({
          ...testSync,
          principal: ({ request }) => request.headers.get("x-user") ?? "anonymous",
        })
      )
      .post("/cards", ({ set }) => {
        calls += 1;
        set.headers["set-cookie"] = `request=${calls}; Path=/`;
        return { calls };
      });
    const requestForPrincipal = (principal: string) =>
      app.handle(
        new Request("http://localhost/cards", {
          headers: { "Idempotency-Key": "same", "x-user": principal },
          method: "POST",
        })
      );

    const alice = await requestForPrincipal("alice");
    const bob = await requestForPrincipal("bob");
    const aliceReplay = await requestForPrincipal("alice");

    expect(await alice.json()).toEqual({ calls: 1 });
    expect(await bob.json()).toEqual({ calls: 2 });
    expect(await aliceReplay.json()).toEqual({ calls: 1 });
    expect(aliceReplay.headers.get("set-cookie")).toBeNull();
    expect(calls).toBe(2);
  } finally {
    resetSyncTestState();
  }
});

test("furinSync refuses unbounded Response bodies without re-executing retries", async () => {
  resetSyncTestState();
  try {
    let calls = 0;
    const app = new Elysia().use(furinSync(testSync)).post("/download", () => {
      calls += 1;
      return new Response("ok");
    });
    const request = () =>
      app.handle(
        new Request("http://localhost/download", {
          headers: { "Idempotency-Key": "unbounded-response" },
          method: "POST",
        })
      );

    let response = await request();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "FURIN_UNREPLAYABLE_SYNC_RESPONSE",
    });

    response = await request();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "FURIN_UNREPLAYABLE_SYNC_RESPONSE",
    });
    expect(calls).toBe(1);
  } finally {
    resetSyncTestState();
  }
});

test("furinSync publishes invalidations for successful mutations with unreplayable responses", async () => {
  resetSyncTestState();
  const completed: CompleteMutationInput[] = [];
  const published: string[] = [];
  const lease: MutationLease = {
    id: "lease-unreplayable-invalidation",
    key: "POST:/download:unreplayable-invalidation",
    leaseMs: 30_000,
    principal: "principal",
  };
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: () => Promise.resolve({ kind: "execute", lease }),
    completeMutation: (input) => {
      completed.push(input);
      return Promise.resolve({ cursor: "7", kind: "committed" });
    },
    currentCursor: () => Promise.resolve("0"),
    readChanges: () => Promise.resolve({ changes: [], cursor: "0", hasMore: false, reset: false }),
    renewMutation: () => Promise.resolve("renewed"),
    scope: "distributed",
  };
  const notifier: SyncNotifier = {
    publish: (cursor) => {
      published.push(cursor);
      return Promise.resolve();
    },
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };
  const app = new Elysia()
    .use(furinSync({ adapter, notifier, principal: () => "principal" }))
    .post("/download", ({ invalidate }) => {
      invalidate({ path: "/board", type: "layout" });
      return new Response("ok");
    });

  try {
    const response = await _runWithRequestInvalidationScope(() =>
      app.handle(
        new Request("http://localhost/download", {
          headers: { "Idempotency-Key": "unreplayable-invalidation" },
          method: "POST",
        })
      )
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("x-furin-revalidate")).toBe("/board:layout");
    expect(completed[0]?.invalidations).toEqual([
      { kind: "path", path: "/board", type: "layout" },
      { kind: "tags", tags: [queryTag({ id: "/download", scope: {} })] },
    ]);
    expect(published).toEqual(["7"]);
  } finally {
    resetSyncTestState();
  }
});

test("furinSync replays bounded Response bodies", async () => {
  resetSyncTestState();
  try {
    let calls = 0;
    const app = new Elysia().use(furinSync(testSync)).post("/created", () => {
      calls += 1;
      return new Response("created", {
        headers: { "content-length": "7", "x-route": "created" },
        status: 201,
      });
    });
    const request = () =>
      app.handle(
        new Request("http://localhost/created", {
          headers: { "Idempotency-Key": "bounded-response" },
          method: "POST",
        })
      );

    let response = await request();
    expect(response.status).toBe(201);
    expect(response.headers.get("x-route")).toBe("created");
    expect(await response.text()).toBe("created");

    response = await request();
    expect(response.status).toBe(201);
    expect(response.headers.get("x-route")).toBe("created");
    expect(await response.text()).toBe("created");
    expect(calls).toBe(1);
  } finally {
    resetSyncTestState();
  }
});

test("furinSync refuses oversized Response bodies without re-executing retries", async () => {
  resetSyncTestState();
  try {
    let calls = 0;
    const app = new Elysia().use(furinSync(testSync)).post("/large", () => {
      calls += 1;
      return new Response("too large", {
        headers: { "content-length": String(MAX_SYNC_REPLAY_RESPONSE_BYTES + 1) },
      });
    });
    const request = () =>
      app.handle(
        new Request("http://localhost/large", {
          headers: { "Idempotency-Key": "oversized-response" },
          method: "POST",
        })
      );

    let response = await request();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "FURIN_UNREPLAYABLE_SYNC_RESPONSE",
    });

    response = await request();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      code: "FURIN_UNREPLAYABLE_SYNC_RESPONSE",
    });
    expect(calls).toBe(1);
  } finally {
    resetSyncTestState();
  }
});

test("sync changes exposes a refresh cursor without private durable invalidations", async () => {
  const cursor = "12";
  const reads: ReadChangesInput[] = [];
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: () => Promise.resolve({ kind: "conflict", reason: "in-progress" }),
    completeMutation: () => Promise.resolve({ kind: "lost" }),
    currentCursor: () => Promise.resolve(cursor),
    readChanges: (input) => {
      reads.push(input);
      return Promise.resolve({
        changes: [
          {
            cursor,
            invalidations: [{ kind: "path", path: "/board", type: "layout" }],
          },
        ],
        cursor,
        hasMore: false,
        reset: false,
      });
    },
    renewMutation: () => Promise.resolve("lost"),
    scope: "distributed",
  };
  const app = new Elysia().use(
    createSyncChangesPlugin({ adapter, notifier: testNotifier, principal: () => "principal" })
  );

  const response = await app.handle(
    new Request("http://localhost/_furin/sync/changes?after=9&limit=25")
  );
  expect(response.status).toBe(200);
  // A custom adapter records no provenance: its changes refresh the route, never naming the path.
  expect(await response.json()).toEqual({
    changes: [{ cursor, invalidations: [{ kind: "path", path: "/", type: "layout" }], tokens: [] }],
    cursor,
    hasMore: false,
    reset: false,
  });
  expect(reads).toEqual([{ after: "9", limit: 25 }]);

  const removedStream = await app.handle(new Request("http://localhost/_furin/sync"));
  expect(removedStream.status).toBe(404);
});

test("sync cursor polling recovers when notifier subscription fails", async () => {
  resetSyncTestState();
  const intervalDelays: number[] = [];
  const originalSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    intervalDelays.push(args[1] ?? 0);
    return originalSetInterval(...args);
  }) as typeof setInterval;
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: () => Promise.resolve({ kind: "conflict", reason: "in-progress" }),
    completeMutation: () => Promise.resolve({ kind: "lost" }),
    currentCursor: () => Promise.resolve("0"),
    readChanges: () => Promise.resolve({ changes: [], cursor: "0", hasMore: false, reset: false }),
    renewMutation: () => Promise.resolve("lost"),
    scope: "distributed",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    recovery: "self",
    subscribe: () => Promise.reject(new Error("notifier unavailable")),
  };

  try {
    const subscription = await subscribeSyncCursor(
      { adapter, notifier, principal: () => "principal" },
      true,
      () => undefined
    );
    expect(intervalDelays).toEqual([250]);
    subscription.unsubscribe();
  } finally {
    globalThis.setInterval = originalSetInterval;
    resetSyncTestState();
  }
});

test("the safety poll interval follows the subscribing runtime, not the mode at import", async () => {
  resetSyncTestState();
  const intervalDelays: number[] = [];
  const originalSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    intervalDelays.push(args[1] ?? 0);
    return originalSetInterval(...args);
  }) as typeof setInterval;
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: () => Promise.resolve({ kind: "conflict", reason: "in-progress" }),
    completeMutation: () => Promise.resolve({ kind: "lost" }),
    currentCursor: () => Promise.resolve("0"),
    readChanges: () => Promise.resolve({ changes: [], cursor: "0", hasMore: false, reset: false }),
    renewMutation: () => Promise.resolve("lost"),
    scope: "distributed",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };

  try {
    // The stream module was imported while the default mode was development.
    __setDevMode(true);
    const production = await subscribeSyncCursor(
      { adapter, notifier, principal: () => "principal" },
      false,
      () => undefined
    );
    __setDevMode(false);
    const development = await subscribeSyncCursor(
      { adapter: { ...adapter }, notifier, principal: () => "principal" },
      true,
      () => undefined
    );
    expect(intervalDelays).toEqual([15_000, 250]);
    production.unsubscribe();
    development.unsubscribe();
  } finally {
    __setDevMode(originalDevMode);
    globalThis.setInterval = originalSetInterval;
    resetSyncTestState();
  }
});

test("sync cursor does not poll when the notifier recovers missed notifications", async () => {
  resetSyncTestState();
  const intervalDelays: number[] = [];
  const originalSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    intervalDelays.push(args[1] ?? 0);
    return originalSetInterval(...args);
  }) as typeof setInterval;
  let cursorReads = 0;
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: () => Promise.resolve({ kind: "conflict", reason: "in-progress" }),
    completeMutation: () => Promise.resolve({ kind: "lost" }),
    currentCursor: () => {
      cursorReads += 1;
      return Promise.resolve("0");
    },
    readChanges: () => Promise.resolve({ changes: [], cursor: "0", hasMore: false, reset: false }),
    renewMutation: () => Promise.resolve("lost"),
    scope: "distributed",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    recovery: "self",
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };

  try {
    const subscription = await subscribeSyncCursor(
      { adapter, notifier, principal: () => "principal" },
      true,
      () => undefined
    );
    expect(cursorReads).toBe(1);
    expect(intervalDelays).toEqual([]);
    subscription.unsubscribe();
  } finally {
    globalThis.setInterval = originalSetInterval;
    resetSyncTestState();
  }
});
