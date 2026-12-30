import { afterAll, afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { Context } from "elysia";
import type { HTTPHeaders } from "elysia/types";
import {
  __resetCacheState,
  waitForPendingISRRevalidations,
} from "../../../src/server/cache/index.ts";
import { getISRCache, setISRCache } from "../../../src/server/cache/isr.ts";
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
import { scanPages } from "../../../src/server/router/discovery.ts";
import type { ResolvedRoute } from "../../../src/server/router/types.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";

const originalDevMode = IS_DEV;
afterAll(() => __setDevMode(originalDevMode));
afterEach(() => __clearInstanceRegistry());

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

/** `/isr-page` at `revalidate: 60, expire: 300`, its loader returning how often it ran. */
async function expiringRoute(): Promise<{
  calls: () => number;
  route: ResolvedRoute;
  root: Awaited<ReturnType<typeof scanPages>>["root"];
}> {
  const fixture = await scanPages({
    pagesDir: join(import.meta.dir, "../../fixtures/pages/default"),
    prefix: "",
    style: "tanstack",
  });
  const matched = fixture.routes.find((candidate) => candidate.pattern === "/isr-page");
  if (!matched) {
    throw new Error("Missing ISR fixture");
  }
  let loaderCalls = 0;
  const route: ResolvedRoute = {
    ...matched,
    page: {
      ...matched.page,
      expire: 300,
      loader: () => {
        loaderCalls += 1;
        return { timestamp: loaderCalls };
      },
      revalidate: 60,
    },
  };
  return { calls: () => loaderCalls, root: fixture.root, route };
}

/** Renders the page once, then ages its cached entry by `ageSeconds`. */
async function cachedAt(ageSeconds: number) {
  const { calls, root, route } = await expiringRoute();
  await handleISR(route, createContext("/isr-page"), root, "test");
  const cached = getISRCache("/isr-page");
  if (!cached) {
    throw new Error("ISR entry was not stored");
  }
  setISRCache("/isr-page", { ...cached, generatedAt: Date.now() - ageSeconds * 1000 });
  const request = () => handleISR(route, createContext("/isr-page"), root, "test");
  return { calls, request };
}

async function inProductionInstance(run: () => Promise<void>): Promise<void> {
  const instance = registerInstance(createInstance("", "/isr-expire/pages"));
  __setDevMode(false);
  try {
    await withInstance(instance, run);
  } finally {
    withInstance(instance, () => __resetCacheState());
    __setDevMode(true);
  }
}

test("an ISR entry younger than revalidate is served without a render", async () => {
  await inProductionInstance(async () => {
    const { calls, request } = await cachedAt(30);
    expect(await request()).toContain('data-timestamp="1"');
    await waitForPendingISRRevalidations();
    expect(calls()).toBe(1);
  });
});

test("an ISR entry between revalidate and expire is served, then rendered in the background", async () => {
  await inProductionInstance(async () => {
    const { calls, request } = await cachedAt(120);
    expect(await request()).toContain('data-timestamp="1"');
    await waitForPendingISRRevalidations();
    expect(calls()).toBe(2);
    expect(await request()).toContain('data-timestamp="2"');
  });
});

test("an ISR entry older than expire is rendered before the response", async () => {
  await inProductionInstance(async () => {
    const { calls, request } = await cachedAt(400);
    expect(await request()).toContain('data-timestamp="2"');
    await waitForPendingISRRevalidations();
    expect(calls()).toBe(2);
  });
});

const EXPIRED_PAYLOAD = JSON.stringify({ html: "<html>expired</html>", ndjson: "{}\n" });
const SHARED_IDENTITY: PageCacheIdentity = {
  buildId: "test",
  key: "/isr-page",
  mode: "isr",
  path: "/isr-page",
  scope: "",
  tags: [],
};

/** A shared page cache holding a `/isr-page` render 400 s old, past `expire: 300`. */
async function sharedCacheWithExpiredEntry(): Promise<PageCacheAdapter> {
  const cache = createMemoryPageCache();
  const lease = await cache.acquire({ identity: SHARED_IDENTITY, leaseMs: 30_000 });
  if (!lease) {
    throw new Error("Missing cache lease");
  }
  await cache.commit({
    entry: { cachedAt: Date.now() - 400_000, payload: EXPIRED_PAYLOAD, revalidate: 60 },
    identity: SHARED_IDENTITY,
    lease,
  });
  await cache.release({ identity: SHARED_IDENTITY, lease });
  return cache;
}

async function inSharedCacheInstance(
  cache: PageCacheAdapter,
  run: () => Promise<void>
): Promise<void> {
  const instance = registerInstance(createInstance("", "/isr-expire-shared/pages"));
  instance.buildId = "test";
  setPageCacheAdapter(instance, cache);
  __setDevMode(false);
  try {
    await withInstance(instance, run);
  } finally {
    resetPageCacheAdapter(instance);
    withInstance(instance, () => __resetCacheState());
    __setDevMode(true);
  }
}

test("a shared ISR entry older than expire is rendered before the response", async () => {
  const cache = await sharedCacheWithExpiredEntry();
  await inSharedCacheInstance(cache, async () => {
    const { calls, root, route } = await expiringRoute();
    const html = await handleISR(route, createContext("/isr-page"), root, "test");
    expect(html).toContain('data-timestamp="1"');
    expect(calls()).toBe(1);
  });
});

test("a replica waits for the render that replaces an expired shared entry", async () => {
  const cache = await sharedCacheWithExpiredEntry();
  const otherReplica = await cache.acquire({ identity: SHARED_IDENTITY, leaseMs: 30_000 });
  if (!otherReplica) {
    throw new Error("Missing cache lease");
  }
  await inSharedCacheInstance(cache, async () => {
    const { calls, root, route } = await expiringRoute();
    const response = handleISR(route, createContext("/isr-page"), root, "test");
    await Bun.sleep(50);
    await cache.commit({
      entry: {
        cachedAt: Date.now(),
        payload: JSON.stringify({ html: "<html>replaced</html>", ndjson: "{}\n" }),
        revalidate: 60,
      },
      identity: SHARED_IDENTITY,
      lease: otherReplica,
    });
    await cache.release({ identity: SHARED_IDENTITY, lease: otherReplica });
    expect(await response).toContain("replaced");
    expect(calls()).toBe(0);
  });
});

test("an ISR layout's expire bounds the age of the documents below it", async () => {
  await inProductionInstance(async () => {
    const { root, route } = await expiringRoute();
    let layoutCalls = 0;
    const [rootLayout, ...rest] = route.routeChain;
    if (!rootLayout) {
      throw new Error("Missing root layout");
    }
    const underLayout: ResolvedRoute = {
      ...route,
      page: { ...route.page, expire: undefined },
      routeChain: [
        {
          ...rootLayout,
          expire: 300,
          loader: () => {
            layoutCalls += 1;
            return { layoutCalls };
          },
          mode: "isr",
          revalidate: 60,
        },
        ...rest,
      ],
    };
    await handleISR(underLayout, createContext("/isr-page"), root, "test");
    const cached = getISRCache("/isr-page");
    if (!cached) {
      throw new Error("ISR entry was not stored");
    }
    setISRCache("/isr-page", { ...cached, generatedAt: Date.now() - 400_000 });
    expect(await handleISR(underLayout, createContext("/isr-page"), root, "test")).toContain(
      'data-timestamp="2"'
    );
    expect(layoutCalls).toBe(2);
  });
});

test("a CDN may keep an ISR response only until the entry reaches expire", async () => {
  await inProductionInstance(async () => {
    const { root, route } = await expiringRoute();
    await handleISR(route, createContext("/isr-page"), root, "test");
    const cached = getISRCache("/isr-page");
    if (!cached) {
      throw new Error("ISR entry was not stored");
    }
    const headersAt = async (ageSeconds: number) => {
      setISRCache("/isr-page", { ...cached, generatedAt: Date.now() - ageSeconds * 1000 });
      const ctx = createContext("/isr-page");
      await handleISR(route, ctx, root, "test");
      await waitForPendingISRRevalidations();
      return ctx.set.headers["cdn-cache-control"];
    };
    // Half seconds keep the rounded-down window stable while the test runs.
    expect(await headersAt(30.5)).toBe("public, max-age=60, stale-while-revalidate=209");
    expect(await headersAt(290.5)).toBe("public, max-age=0, stale-while-revalidate=9");
  });
});

test("a fresh ISR response near expire is not kept past it", async () => {
  await inProductionInstance(async () => {
    const { root, route } = await expiringRoute();
    const close: ResolvedRoute = { ...route, page: { ...route.page, expire: 61 } };
    await handleISR(close, createContext("/isr-page"), root, "test");
    const cached = getISRCache("/isr-page");
    if (!cached) {
      throw new Error("ISR entry was not stored");
    }
    setISRCache("/isr-page", { ...cached, generatedAt: Date.now() - 30_500 });
    const ctx = createContext("/isr-page");
    await handleISR(close, ctx, root, "test");
    expect(ctx.set.headers["cdn-cache-control"]).toBe(
      "public, max-age=30, stale-while-revalidate=0"
    );
  });
});

test("an entry that expires during its background render waits for that render", async () => {
  await inProductionInstance(async () => {
    const { calls, request } = await cachedAt(290);
    const { root, route } = await expiringRoute();
    const gate = Promise.withResolvers<void>();
    let gatedCalls = 0;
    const gated: ResolvedRoute = {
      ...route,
      page: {
        ...route.page,
        loader: async () => {
          gatedCalls += 1;
          await gate.promise;
          return { timestamp: 10 + gatedCalls };
        },
      },
    };
    expect(await handleISR(gated, createContext("/isr-page"), root, "test")).toContain(
      'data-timestamp="1"'
    );
    const cached = getISRCache("/isr-page");
    if (!cached) {
      throw new Error("ISR entry was not stored");
    }
    setISRCache("/isr-page", { ...cached, generatedAt: Date.now() - 400_000 });
    const expired = handleISR(gated, createContext("/isr-page"), root, "test");
    await Bun.sleep(20);
    gate.resolve();
    expect(await expired).toContain('data-timestamp="11"');
    expect(gatedCalls).toBe(1);
    expect(calls()).toBe(1);
    expect(await request()).toContain('data-timestamp="11"');
  });
});
