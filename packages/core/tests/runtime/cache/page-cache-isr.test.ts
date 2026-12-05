import { afterAll, afterEach, expect, jest, test } from "bun:test";
import { join } from "node:path";
import { treaty } from "@elysia/eden";
import { type Context, Elysia } from "elysia";
import type { HTTPHeaders } from "elysia/types";
import { furinSync } from "../../../src/client.ts";
import { revalidateTag } from "../../../src/server/auto-invalidate/index.ts";
import { autoInvalidateRegistry } from "../../../src/server/auto-invalidate/registry.ts";
import {
  __resetCacheState,
  revalidatePath,
  waitForPendingISRRevalidations,
} from "../../../src/server/cache/index.ts";
import { deleteISRCache, getISRCache, setISRCache } from "../../../src/server/cache/isr.ts";
import {
  createMemoryPageCache,
  type PageCacheAdapter,
  type PageCacheIdentity,
} from "../../../src/server/cache/page-cache.ts";
import {
  resetPageCacheAdapter,
  setPageCacheAdapter,
} from "../../../src/server/cache/page-cache-state.ts";
import {
  __clearInstanceRegistry,
  createInstance,
  registerInstance,
  withInstance,
} from "../../../src/server/instance.ts";
import { handleISR } from "../../../src/server/render/index.ts";
import { handleISRData } from "../../../src/server/render/isr.ts";
import { scanPages } from "../../../src/server/router/discovery.ts";
import type { ResolvedRoute } from "../../../src/server/router/types.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { notFound } from "../../../src/shared/not-found.ts";
import { queryTag, queryTags } from "../../../src/shared/sync-query.ts";
import { waitFor } from "../../support/wait.ts";

const originalDevMode = IS_DEV;
afterAll(() => __setDevMode(originalDevMode));
afterEach(() => __clearInstanceRegistry());

// Shared ISR entries store the document and its navigation data together.
const STALE_PAYLOAD = JSON.stringify({ html: "<html>stale</html>", ndjson: "{}\n" });

function createContext(path: string): Context {
  return {
    cookie: {},
    headers: {},
    params: {},
    path,
    query: {},
    redirect: (url: string) => new Response(null, { headers: { Location: url }, status: 302 }),
    request: new Request(`http://localhost${path}`),
    set: { headers: {} as HTTPHeaders },
  } as Context;
}

/** Advances faked timers in 10ms steps, letting promise continuations and I/O run between them. */
async function advanceFakeTime(ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 10) {
    jest.advanceTimersByTime(10);
    // biome-ignore lint/performance/noAwaitInLoops: each step must settle before time advances again.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

let fixturePromise: ReturnType<typeof scanPages> | undefined;

function scanFixture(): ReturnType<typeof scanPages> {
  fixturePromise ??= scanPages({
    pagesDir: join(import.meta.dir, "../../fixtures/pages/default"),
    prefix: "",
    style: "tanstack",
  });
  return fixturePromise;
}

test("deleting a refreshed local ISR entry removes its invalidation dependency", async () => {
  const fixture = await scanFixture();
  const matched = fixture.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (!matched) {
    throw new Error("Missing ISR fixture");
  }
  const instance = registerInstance(createInstance("", "/local-isr-owner/pages"));
  const route = { ...matched, tags: ["local-isr-owner"] };
  try {
    __setDevMode(false);
    await withInstance(instance, async () => {
      await handleISR(route, createContext("/isr-page"), fixture.root, "test");
      const cached = getISRCache("/isr-page");
      if (!cached) {
        throw new Error("ISR entry was not stored");
      }
      setISRCache("/isr-page", {
        ...cached,
        generatedAt: Date.now() - (cached.revalidate + 1) * 1000,
      });
      await handleISR(route, createContext("/isr-page"), fixture.root, "test");
      await waitForPendingISRRevalidations();
      expect(autoInvalidateRegistry.pathsForTags(["local-isr-owner"])).toContain("/isr-page");
      deleteISRCache("/isr-page");
      expect(autoInvalidateRegistry.pathsForTags(["local-isr-owner"])).toEqual([]);
    });
  } finally {
    withInstance(instance, () => __resetCacheState());
    __setDevMode(true);
  }
});

test("ISR replicas use the configured page cache as their source of truth", (done) => {
  const scenario = runSharedCacheSourceOfTruth();
  scenario.then(() => done(), done);
}, 15_000);

async function runSharedCacheSourceOfTruth(): Promise<void> {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }

  let loaderCalls = 0;
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: {
      ...matched.page,
      loader: () => {
        loaderCalls += 1;
        return { timestamp: loaderCalls };
      },
    },
  };
  const instance = createInstance("", "/app/pages");
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, createMemoryPageCache());

  try {
    await withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
    await withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
  } finally {
    resetPageCacheAdapter(instance);
    __resetCacheState();
  }

  expect(loaderCalls).toBe(1);
}

test("revalidatePath fences an ISR render already running on another replica", (done) => {
  const scenario = runInvalidationRace();
  scenario.then(() => done(), done);
}, 15_000);

async function runInvalidationRace(): Promise<void> {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }

  const gate = Promise.withResolvers<void>();
  let loaderCalls = 0;
  let renderStarted = false;
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: {
      ...matched.page,
      loader: async () => {
        loaderCalls += 1;
        if (loaderCalls === 1) {
          renderStarted = true;
          await gate.promise;
        }
        return { timestamp: loaderCalls };
      },
    },
  };
  const instance = registerInstance(createInstance("", "/replica/pages"));
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, createMemoryPageCache());

  try {
    const firstRender = withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
    await waitFor(() => renderStarted, "Timed out waiting for the ISR render to start", 2000);
    await revalidatePath("/isr-page", "page");
    gate.resolve();
    await firstRender;

    await withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
  } finally {
    gate.resolve();
    resetPageCacheAdapter(instance);
    __resetCacheState();
  }

  expect(loaderCalls).toBe(2);
}

test("stale ISR refreshes the shared entry", (done) => {
  const scenario = runStaleISRRefresh();
  scenario.then(() => done(), done);
}, 15_000);

test("background regeneration keeps the query tags it discovered on the shared ISR entry", async () => {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (!matched) {
    throw new Error("Missing ISR fixture");
  }
  const query = { id: "cards", scope: {}, session: "public" };
  let reads = 0;
  const api = treaty(
    new Elysia().get("/cards", ({ set }) => {
      reads += 1;
      set.headers["x-furin-query"] = JSON.stringify(query);
      return { timestamp: 2 };
    })
  ).use(furinSync);
  const route = {
    ...matched,
    tags: undefined,
    page: {
      ...matched.page,
      loader: async () => (await api.cards.get.live()).data ?? {},
    },
  };
  const instance = registerInstance(createInstance("", "/background-query/pages"));
  instance.buildId = "build-a";
  const cache = createMemoryPageCache();
  const identity: PageCacheIdentity = {
    buildId: instance.buildId,
    key: "/isr-page",
    mode: "isr",
    path: "/isr-page",
    scope: "",
    tags: [queryTag(query)],
  };
  const lease = await cache.acquire({ identity, leaseMs: 30_000 });
  if (!lease) {
    throw new Error("Missing cache lease");
  }
  await cache.commit({
    identity,
    lease,
    entry: {
      cachedAt: 0,
      payload: STALE_PAYLOAD,
      revalidate: 60,
    },
  });
  setPageCacheAdapter(instance, { ...cache, read: () => cache.read(identity) });
  try {
    await withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
    await waitForPendingISRRevalidations();
    expect(reads).toBe(1);
    expect((await cache.read(identity))?.payload).not.toBe(STALE_PAYLOAD);
    await cache.invalidate({ kind: "tags", scope: "", tags: [queryTag(query)] });
    expect(await cache.read(identity)).toBeNull();
  } finally {
    resetPageCacheAdapter(instance);
    __resetCacheState();
  }
});

async function runStaleISRRefresh(): Promise<void> {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }

  let loaderCalls = 0;
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: {
      ...matched.page,
      loader: () => {
        loaderCalls += 1;
        return { timestamp: loaderCalls };
      },
    },
  };
  const instance = registerInstance(createInstance("", "/shared-cache/pages"));
  instance.buildId = "build-a";
  const cache = createMemoryPageCache();
  const identity: PageCacheIdentity = {
    buildId: instance.buildId,
    key: "/isr-page",
    mode: "isr",
    path: "/isr-page",
    scope: "",
    tags: route.tags ?? [],
  };
  const lease = await cache.acquire({ identity, leaseMs: 30_000 });
  if (lease === null) {
    throw new Error("Expected the stale-entry lease");
  }
  await cache.commit({
    entry: { cachedAt: 0, payload: STALE_PAYLOAD, revalidate: 60 },
    identity,
    lease,
  });
  setPageCacheAdapter(instance, cache);

  try {
    const html = await withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
    expect(html).toBe("<html>stale</html>");
    await waitForPendingISRRevalidations();
    expect((await cache.read(identity))?.payload).not.toBe(STALE_PAYLOAD);
  } finally {
    resetPageCacheAdapter(instance);
    __resetCacheState();
  }

  expect(loaderCalls).toBe(1);
}

test("shared invalidation failure does not reject background ISR work", (done) => {
  runBackgroundInvalidationFailure().then(() => done(), done);
}, 15_000);

async function runBackgroundInvalidationFailure(): Promise<void> {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: { ...matched.page, loader: () => notFound({}) },
  };
  const instance = createInstance("", "/background-invalidation/pages");
  instance.buildId = "build-a";
  const memory = createMemoryPageCache();
  const cache: PageCacheAdapter = {
    ...memory,
    invalidate: () => Promise.reject(new Error("cache unavailable")),
  };
  const identity: PageCacheIdentity = {
    buildId: instance.buildId,
    key: "/isr-page",
    mode: "isr",
    path: "/isr-page",
    scope: "",
    tags: route.tags ?? [],
  };
  const lease = await memory.acquire({ identity, leaseMs: 30_000 });
  if (lease === null) {
    throw new Error("Expected the stale-entry lease");
  }
  await memory.commit({
    entry: { cachedAt: 0, payload: STALE_PAYLOAD, revalidate: 60 },
    identity,
    lease,
  });
  setPageCacheAdapter(instance, cache);
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);

  try {
    const html = await withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
    expect(html).toBe("<html>stale</html>");
    await waitForPendingISRRevalidations();
    await Bun.sleep(0);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    resetPageCacheAdapter(instance);
    __resetCacheState();
  }
}

test("revalidateTag invalidates shared ISR entries", async () => {
  const instance = registerInstance(createInstance("", "/tagged/pages"));
  instance.buildId = "build-a";
  const cache = createMemoryPageCache();
  const identity: PageCacheIdentity = {
    buildId: instance.buildId,
    key: "/posts",
    mode: "isr",
    path: "/posts",
    scope: "",
    tags: ["posts"],
  };
  const lease = await cache.acquire({ identity, leaseMs: 30_000 });
  if (lease === null) {
    throw new Error("Expected the tagged-entry lease");
  }
  await cache.commit({
    entry: { cachedAt: Date.now(), payload: "<html>posts</html>", revalidate: 60 },
    identity,
    lease,
  });
  setPageCacheAdapter(instance, cache);

  try {
    expect(await revalidateTag("posts")).toBe(true);
    expect(await cache.read(identity)).toBeNull();
  } finally {
    resetPageCacheAdapter(instance);
    __resetCacheState();
  }
});

test("ISR stores a page on its first render with the query tags it discovered", async () => {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (!matched) {
    throw new Error("Route /isr-page not found");
  }
  const identity = { id: "board.cards", scope: { boardId: "alpha" }, session: "alice" };
  let value = 1;
  let reads = 0;
  const api = treaty(
    new Elysia().get("/cards", ({ set }) => {
      reads += 1;
      set.headers["x-furin-query"] = JSON.stringify(identity);
      return { timestamp: value };
    })
  ).use(furinSync);
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: { ...matched.page, loader: async () => (await api.cards.get.live()).data ?? {} },
    tags: undefined,
  };
  const instance = registerInstance(createInstance("", "/eden-dependency/pages"));
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, createMemoryPageCache());
  const render = (context: Context) =>
    withInstance(instance, () => handleISR(route, context, result.root, instance.buildId));
  try {
    const first = createContext("/isr-page");
    await render(first);
    expect(first.set.headers["cache-control"]).toContain("s-maxage=");
    await render(createContext("/isr-page"));
    await render(createContext("/isr-page"));
    expect(reads).toBe(1);

    value = 2;
    // The shared entry itself must carry the discovered tag, not just this process's registry.
    withInstance(instance, () => autoInvalidateRegistry.reset());
    expect(await revalidateTag(queryTag(identity))).toBe(true);
    const fresh = await render(createContext("/isr-page"));
    expect(fresh).toContain('data-timestamp="2"');
    expect(reads).toBe(2);
  } finally {
    resetPageCacheAdapter(instance);
    __resetCacheState();
  }
});

test("revalidateTag reaches the shared cache through its tag index only", async () => {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (!matched) {
    throw new Error("Route /isr-page not found");
  }
  const route: ResolvedRoute = { ...matched, mode: "isr", tags: ["posts"] };
  const instance = registerInstance(createInstance("", "/tag-index/pages"));
  instance.buildId = "build-a";
  const memory = createMemoryPageCache();
  const invalidations: string[] = [];
  setPageCacheAdapter(instance, {
    ...memory,
    invalidate: (input) => {
      invalidations.push(input.kind);
      return memory.invalidate(input);
    },
  });
  try {
    await withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
    withInstance(instance, () =>
      autoInvalidateRegistry.registerLoaderTags("/isr-page", ["posts"], "eden-queries")
    );

    expect(await revalidateTag("posts")).toBe(true);
    expect(invalidations).toEqual(["tags"]);
  } finally {
    resetPageCacheAdapter(instance);
    __resetCacheState();
  }
});

test("ISR responses tag the physical path and every tag the render read", async () => {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (!matched) {
    throw new Error("Route /isr-page not found");
  }
  const identity = { id: "board.cards", scope: { boardId: "alpha" }, session: "public" };
  const api = treaty(
    new Elysia().get("/cards", ({ set }) => {
      set.headers["x-furin-query"] = JSON.stringify(identity);
      return { timestamp: 1 };
    })
  ).use(furinSync);
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: { ...matched.page, loader: async () => (await api.cards.get.live()).data ?? {} },
    tags: ["cards"],
  };
  const instance = registerInstance(createInstance("/shop", "/cache-tag/pages"));
  instance.buildId = "build-a";
  const expected = ["/shop/isr-page", "cards", ...queryTags(identity)]
    .map((value) => value.replaceAll(",", "%2C"))
    .join(",");
  try {
    const miss = createContext("/shop/isr-page");
    await withInstance(instance, () => handleISR(route, miss, result.root, instance.buildId));
    expect(miss.set.headers["cache-tag"]).toBe(expected);
    const hit = createContext("/shop/isr-page");
    await withInstance(instance, () => handleISR(route, hit, result.root, instance.buildId));
    expect(hit.set.headers["cache-tag"]).toBe(expected);
    const data = await withInstance(instance, () =>
      handleISRData(
        route,
        createContext("/shop/isr-page"),
        result.root,
        instance.buildId,
        undefined
      )
    );
    expect(data.type === "payload" && data.headers["cache-tag"]).toBe(expected);
  } finally {
    __resetCacheState();
  }
});

test("ISR renders fresh with no-store when the shared cache is unavailable", async () => {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }

  let loaderCalls = 0;
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: {
      ...matched.page,
      loader: () => {
        loaderCalls += 1;
        return { timestamp: loaderCalls };
      },
    },
  };
  const unavailable = (): Promise<never> => Promise.reject(new Error("cache unavailable"));
  const cache: PageCacheAdapter = {
    acquire: unavailable,
    commit: unavailable,
    invalidate: unavailable,
    read: unavailable,
    release: unavailable,
  };
  const instance = createInstance("", "/unavailable/pages");
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, cache);
  const ctx = createContext("/isr-page");

  try {
    const html = await withInstance(instance, () =>
      handleISR(route, ctx, result.root, instance.buildId)
    );
    expect(html).toContain("ISR Page");
  } finally {
    resetPageCacheAdapter(instance);
  }

  expect(loaderCalls).toBe(1);
  expect(ctx.set.headers["cache-control"]).toBe("no-store");
});

test("a page cache that stops answering degrades to a fresh no-store render quickly", async () => {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }
  const hang = (): Promise<never> => new Promise<never>(() => undefined);
  const instance = createInstance("", "/hung-cache/pages");
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, {
    acquire: hang,
    commit: hang,
    invalidate: hang,
    read: hang,
    release: hang,
  });
  const ctx = createContext("/isr-page");
  const started = performance.now();
  try {
    const html = await withInstance(instance, () =>
      handleISR(matched, ctx, result.root, instance.buildId)
    );
    expect(html).toContain("ISR Page");
  } finally {
    resetPageCacheAdapter(instance);
  }

  expect(performance.now() - started).toBeLessThan(1000);
  expect(ctx.set.headers["cache-control"]).toBe("no-store");
}, 5000);

test("a failing page cache is skipped after repeated failures", async () => {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }
  let calls = 0;
  const unavailable = (): Promise<never> => {
    calls += 1;
    return Promise.reject(new Error("cache unavailable"));
  };
  const instance = createInstance("", "/failing-cache/pages");
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, {
    acquire: unavailable,
    commit: unavailable,
    invalidate: unavailable,
    read: unavailable,
    release: unavailable,
  });
  try {
    for (let request = 0; request < 10; request += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each request must observe the previous failures.
      await withInstance(instance, () =>
        handleISR(matched, createContext("/isr-page"), result.root, instance.buildId)
      );
    }
  } finally {
    resetPageCacheAdapter(instance);
  }

  expect(calls).toBe(3);
});

test("a lease granted after the request gave up is released", async () => {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }
  const memory = createMemoryPageCache();
  const released = Promise.withResolvers<void>();
  const instance = createInstance("", "/late-lease/pages");
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, {
    ...memory,
    acquire: async (input) => {
      await Bun.sleep(400);
      return memory.acquire(input);
    },
    release: async (input) => {
      await memory.release(input);
      released.resolve();
    },
  });
  try {
    await withInstance(instance, () =>
      handleISR(matched, createContext("/isr-page"), result.root, instance.buildId)
    );
    await released.promise;
  } finally {
    resetPageCacheAdapter(instance);
  }
});

test("a render lease is released while the page cache breaker is open", async () => {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }
  const gate = Promise.withResolvers<void>();
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: {
      ...matched.page,
      loader: async () => {
        await gate.promise;
        return { timestamp: 1 };
      },
    },
  };
  const memory = createMemoryPageCache();
  let failing = false;
  let released = false;
  const instance = createInstance("", "/breaker-release/pages");
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, {
    ...memory,
    commit: () => Promise.reject(new Error("cache unavailable")),
    read: (identity) =>
      failing ? Promise.reject(new Error("cache unavailable")) : memory.read(identity),
    release: async (input) => {
      await memory.release(input);
      released = true;
    },
  });
  const render = () =>
    withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
  try {
    const leader = render();
    await Bun.sleep(20);
    failing = true;
    const followers = [render(), render()];
    await Bun.sleep(20);
    gate.resolve();
    await Promise.all([leader, ...followers]);
  } finally {
    resetPageCacheAdapter(instance);
  }

  expect(released).toBe(true);
});

test("concurrent ISR misses share one render", (done) => {
  const scenario = runConcurrentISRMisses();
  scenario.then(() => done(), done);
}, 15_000);

async function runConcurrentISRMisses(): Promise<void> {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }

  const gate = Promise.withResolvers<void>();
  let loaderCalls = 0;
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: {
      ...matched.page,
      loader: async () => {
        loaderCalls += 1;
        if (loaderCalls === 1) {
          await gate.promise;
        }
        return { timestamp: loaderCalls };
      },
    },
  };
  const instance = createInstance("", "/concurrent/pages");
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, createMemoryPageCache());

  try {
    const first = withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
    await waitFor(() => loaderCalls === 1, "Timed out waiting for the ISR render to start", 2000);
    const second = withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
    await Bun.sleep(10);
    expect(loaderCalls).toBe(1);
    gate.resolve();
    await Promise.all([first, second]);
  } finally {
    gate.resolve();
    resetPageCacheAdapter(instance);
  }

  expect(loaderCalls).toBe(1);
}

test("a slow shared ISR miss does not trigger follower renders", (done) => {
  runSlowConcurrentISRMisses().then(() => done(), done);
}, 15_000);

async function runSlowConcurrentISRMisses(): Promise<void> {
  __setDevMode(false);
  const result = await scanFixture();
  const matched = result.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (matched === undefined) {
    throw new Error("Route /isr-page not found");
  }

  const gate = Promise.withResolvers<void>();
  let loaderCalls = 0;
  const route: ResolvedRoute = {
    ...matched,
    mode: "isr",
    page: {
      ...matched.page,
      loader: async () => {
        loaderCalls += 1;
        if (loaderCalls === 1) {
          await gate.promise;
        }
        return { timestamp: loaderCalls };
      },
    },
  };
  const instance = createInstance("", "/slow-concurrent/pages");
  instance.buildId = "build-a";
  setPageCacheAdapter(instance, createMemoryPageCache());
  const followerContext = createContext("/isr-page");

  try {
    const leader = withInstance(instance, () =>
      handleISR(route, createContext("/isr-page"), result.root, instance.buildId)
    );
    await waitFor(() => loaderCalls === 1, "Timed out waiting for the ISR render to start", 2000);
    jest.useFakeTimers();
    const follower = withInstance(instance, () =>
      handleISR(route, followerContext, result.root, instance.buildId)
    );
    await advanceFakeTime(2100);
    expect(loaderCalls).toBe(1);
    gate.resolve();
    let settled = false;
    const renders = Promise.all([leader, follower]).finally(() => {
      settled = true;
    });
    while (!settled) {
      // biome-ignore lint/performance/noAwaitInLoops: the follower polls on faked timers until the leader's entry lands.
      await advanceFakeTime(10);
    }
    await renders;
  } finally {
    jest.useRealTimers();
    gate.resolve();
    resetPageCacheAdapter(instance);
  }

  expect(loaderCalls).toBe(1);
  expect(followerContext.set.headers["cache-control"]).not.toBe("no-store");
}
