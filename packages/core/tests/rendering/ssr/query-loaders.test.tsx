import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { treaty } from "@elysia/eden";
import { type Context, Elysia } from "elysia";
import { renderToString } from "react-dom/server";
import { QueryStore } from "../../../src/client/query-store.ts";
import { furinSync as furinSyncClient, useQuery } from "../../../src/client.ts";
import { autoInvalidateRegistry } from "../../../src/server/auto-invalidate/registry.ts";
import { createMemoryPageCache } from "../../../src/server/cache/page-cache.ts";
import {
  resetPageCacheAdapter,
  setPageCacheAdapter,
} from "../../../src/server/cache/page-cache-state.ts";
import { currentInstance } from "../../../src/server/instance.ts";
import { withDocumentState } from "../../../src/server/render/document.tsx";
import {
  runLoaders,
  runMixedLoaders,
  runNavigationLoaders,
} from "../../../src/server/render/loaders.ts";
import { clearMixedPublicCache } from "../../../src/server/render/mixed-cache.ts";
import { withRequestLoaderData } from "../../../src/server/render/request-loaders.ts";
import { createDeferredRouteFrameStream } from "../../../src/server/render/route-frame-transport.ts";
import type { ResolvedRoute } from "../../../src/server/router/types.ts";
import { __setDevMode } from "../../../src/server/runtime-env.ts";
import { furinSync } from "../../../src/server/sync/plugin.ts";
import { loaderQueryStore } from "../../../src/server/sync/query-context.ts";
import { migrateSqliteSync, sqliteSyncAdapter } from "../../../src/server/sync/sqlite/index.ts";
import { parseDeferredNdjson } from "../../../src/shared/deferred-ndjson.ts";
import type { SerializedRouteMatch } from "../../../src/shared/route-matches.ts";
import { queryTag } from "../../../src/shared/sync-query.ts";

test("loader live reads hydrate useQuery on the server and register URL dependencies", async () => {
  __setDevMode(true);
  const database = new Database(":memory:");
  migrateSqliteSync(database);
  let reads = 0;
  const app = new Elysia()
    .use(
      furinSync({
        adapter: sqliteSyncAdapter({ database, namespace: "query-loader" }),
        principal: () => "alice",
      })
    )
    .get("/boards/:boardId/cards", () => {
      reads += 1;
      return [{ title: "From the loader" }];
    });
  const api = treaty(app).use(furinSyncClient);
  const route = {
    mode: "ssr",
    pattern: "/board/:boardId",
    page: {
      loader: async () => ({
        initialCards: (await api.boards({ boardId: "alpha" }).cards.get.live()).data,
      }),
    },
    routeChain: [],
  } as unknown as ResolvedRoute;
  const context = {
    request: new Request("http://localhost/board/alpha"),
    path: "/board/alpha",
    params: { boardId: "alpha" },
    query: {},
    set: { headers: {} },
  } as unknown as Context;
  try {
    const result = await runLoaders(route, context);
    expect(result.type).toBe("data");
    if (result.type !== "data") {
      throw new Error("Loader failed");
    }
    expect(result.syncData.__furinQueries).toHaveLength(1);
    expect(result.syncData.__furinQueries).toMatchObject([
      { bindings: [{ target: ["initialCards"], source: [] }] },
    ]);
    function View() {
      const { data } = useQuery(api.boards({ boardId: "alpha" }).cards.get.live());
      return <span>{data?.[0]?.title}</span>;
    }
    const html = renderToString(
      withDocumentState(
        <View />,
        { frameworkModules: [], scripts: [], styles: [] } as never,
        undefined,
        result.syncData,
        loaderQueryStore(result) ?? new QueryStore(undefined, undefined)
      )
    );
    expect(html).toContain("From the loader");
    expect(reads).toBe(1);
    for (const scope of [{ boardId: "alpha" }, {}]) {
      expect(
        autoInvalidateRegistry.pathsForTags([queryTag({ id: "/boards/:boardId/cards", scope })])
      ).toContain("/board/alpha");
    }
  } finally {
    autoInvalidateRegistry.unregisterPath("/board/alpha");
    database.close();
  }
});

test("only live GETs register loader dependencies; plain Eden GETs stay untracked", async () => {
  __setDevMode(true);
  const database = new Database(":memory:");
  migrateSqliteSync(database);
  const app = new Elysia()
    .use(
      furinSync({
        adapter: sqliteSyncAdapter({ database, namespace: "live-loader" }),
        principal: () => "alice",
      })
    )
    .get("/boards/:boardId/cards", () => [{ id: "1" }])
    .get("/boards/:boardId/count", () => ({ total: 1 }));
  const api = treaty(app).use(furinSyncClient);
  const route = {
    mode: "ssr",
    pattern: "/live-board/:boardId",
    page: {
      loader: async () => ({
        cards: (await api.boards({ boardId: "alpha" }).cards.get.live()).data,
        count: (await api.boards({ boardId: "alpha" }).count.get()).data,
      }),
    },
    routeChain: [],
  } as unknown as ResolvedRoute;
  const context = {
    request: new Request("http://localhost/live-board/alpha"),
    path: "/live-board/alpha",
    params: { boardId: "alpha" },
    query: {},
    set: { headers: {} },
  } as unknown as Context;
  try {
    const result = await runLoaders(route, context);
    if (result.type !== "data") {
      throw new Error("Loader failed");
    }
    expect(result.syncData.count).toEqual({ total: 1 });
    expect(result.syncData.__furinQueries).toMatchObject([
      { identity: { id: "/boards/:boardId/cards" }, bindings: [{ target: ["cards"], source: [] }] },
    ]);
    const tag = (path: string) => queryTag({ id: `/boards/:boardId/${path}`, scope: {} });
    expect(autoInvalidateRegistry.pathsForTags([tag("cards")])).toContain("/live-board/alpha");
    expect(autoInvalidateRegistry.pathsForTags([tag("count")])).not.toContain("/live-board/alpha");
  } finally {
    autoInvalidateRegistry.unregisterPath("/live-board/alpha");
    database.close();
  }
});

test("a cached public loader preserves nested GET bindings without another API read", async () => {
  __setDevMode(true);
  let reads = 0;
  const api = treaty(
    new Elysia().get("/boards", ({ set }) => {
      reads += 1;
      set.headers["x-furin-query"] = JSON.stringify({
        id: "board.cards",
        scope: { boardId: "alpha" },
      });
      return { cards: [{ title: "Cached" }] };
    })
  ).use(furinSyncClient);
  const route = {
    mode: "ssr",
    path: "/cached-query-test.tsx",
    pattern: "/cached-query-test",
    routeChain: [],
    page: {
      mode: "isr",
      revalidate: 60,
      loader: async () => {
        const { data } = await api.boards.get.live();
        return { cards: data?.cards, nested: { cards: data?.cards }, count: data?.cards.length };
      },
    },
  } as unknown as ResolvedRoute;
  const context = {
    request: new Request("http://localhost/cached-query-test"),
    path: "/cached-query-test",
    params: {},
    query: {},
    set: { headers: {} },
  } as unknown as Context;
  try {
    const first = await runMixedLoaders(route, context);
    const cached = await runMixedLoaders(route, context);
    expect(reads).toBe(1);
    expect(first.type).toBe("data");
    expect(cached.type).toBe("data");
    if (cached.type !== "data") {
      throw new Error("Loader failed");
    }
    expect(cached.syncData.__furinQueries).toMatchObject([
      {
        bindings: [
          { source: ["cards"], target: ["cards"] },
          { source: ["cards"], target: ["nested", "cards"] },
        ],
      },
    ]);
    expect(cached.syncData.count).toBe(1);
  } finally {
    clearMixedPublicCache();
    autoInvalidateRegistry.unregisterPath("/cached-query-test");
  }
});

test("a cached public segment keeps the path a browser client on another base adopts", async () => {
  __setDevMode(true);
  let reads = 0;
  // The server client's base (e.ly) is not the page origin the browser client reads from.
  const api = treaty(
    new Elysia().get("/products", ({ query, set }) => {
      reads += 1;
      set.headers["x-furin-query"] = JSON.stringify({ id: "/products", scope: {} });
      return [{ id: `product-${query.skip}` }];
    })
  ).use(furinSyncClient);
  const route = {
    mode: "ssr",
    path: "/cached-seed-path.tsx",
    pattern: "/cached-seed-path",
    routeChain: [],
    page: {
      mode: "isr",
      revalidate: 60,
      loader: async () => ({
        products: (await api.products.get.live({ query: { skip: "0", take: "25" } })).data,
      }),
    },
  } as unknown as ResolvedRoute;
  const context = {
    request: new Request("http://localhost/cached-seed-path"),
    path: "/cached-seed-path",
    params: {},
    query: {},
    set: { headers: {} },
  } as unknown as Context;
  try {
    const first = await runMixedLoaders(route, context);
    const cached = await runMixedLoaders(route, context);
    expect(reads).toBe(1);
    for (const result of [first, cached]) {
      if (result.type !== "data") {
        throw new Error("Loader failed");
      }
      expect(result.syncData.__furinQueries).toMatchObject([
        { data: [{ id: "product-0" }], path: "/products?skip=0&take=25" },
      ]);
    }
  } finally {
    clearMixedPublicCache();
    autoInvalidateRegistry.unregisterPath("/cached-seed-path");
  }
});

test("a cached public segment never hands a session-bound read to the next visitor", async () => {
  __setDevMode(true);
  const api = treaty(
    new Elysia().get("/stock", ({ set }) => {
      set.headers["x-furin-query"] = JSON.stringify({
        id: "/stock",
        scope: {},
        session: "service-session-5d1c",
      });
      return { units: 4 };
    })
  ).use(furinSyncClient);
  const route = {
    mode: "ssr",
    path: "/session-segment-test.tsx",
    pattern: "/session-segment-test",
    routeChain: [],
    page: {
      mode: "isr",
      revalidate: 60,
      loader: async () => ({ stock: (await api.stock.get.live()).data }),
    },
  } as unknown as ResolvedRoute;
  const context = {
    request: new Request("http://localhost/session-segment-test"),
    path: "/session-segment-test",
    params: {},
    query: {},
    set: { headers: {} },
  } as unknown as Context;
  try {
    await runMixedLoaders(route, context);
    const cached = await runMixedLoaders(route, context);
    if (cached.type !== "data") {
      throw new Error("Loader failed");
    }
    expect(cached.syncData.stock).toEqual({ units: 4 });
    // Neither its session nor a path a browser would adopt it by.
    const seeds = JSON.stringify(cached.syncData.__furinQueries ?? []);
    expect(seeds).not.toContain("service-session-5d1c");
    expect(seeds).not.toContain('"path"');
  } finally {
    clearMixedPublicCache();
    autoInvalidateRegistry.unregisterPath("/session-segment-test");
  }
});

test("a public segment cache does not retain concurrent request GET data", async () => {
  const cache = createMemoryPageCache();
  const payloads: string[] = [];
  const instance = currentInstance();
  let publicReads = 0;
  let privateReads = 0;
  let privateReady = Promise.withResolvers<void>();
  const api = treaty(
    new Elysia()
      .get("/public", ({ set }) => {
        publicReads += 1;
        set.headers["x-furin-query"] = JSON.stringify({ id: "public", scope: {}, session: "test" });
        return { title: "Public" };
      })
      .get("/private", ({ set }) => {
        privateReads += 1;
        set.headers["x-furin-query"] = JSON.stringify({
          id: "private",
          scope: {},
          session: "test",
        });
        return { title: `Secret ${privateReads}` };
      })
  ).use(furinSyncClient);
  const route = {
    mode: "ssr",
    path: "/isolated-query-cache.tsx",
    pattern: "/isolated-query-cache",
    tags: [queryTag({ id: "public", scope: {} }), queryTag({ id: "private", scope: {} })],
    requestKeys: ["privateData"],
    routeChain: [
      {
        requestLoader: () => ({
          privateData: api.private.get.live().then(({ data }) => {
            privateReady.resolve();
            return data;
          }),
        }),
      },
    ],
    page: {
      mode: "isr",
      revalidate: 3600,
      loader: async () => {
        await privateReady.promise;
        return { publicData: (await api.public.get.live()).data };
      },
    },
  } as unknown as ResolvedRoute;
  const context = {
    request: new Request("http://localhost/isolated-query-cache"),
    path: "/isolated-query-cache",
    params: {},
    query: {},
    set: { headers: {} },
  } as unknown as Context;
  try {
    __setDevMode(false);
    setPageCacheAdapter(instance, {
      ...cache,
      commit(input) {
        payloads.push(input.entry.payload);
        return cache.commit(input);
      },
    });
    await runMixedLoaders(route, context);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).not.toContain("Secret");
    privateReady = Promise.withResolvers<void>();
    const second = await runMixedLoaders(route, context);
    if (second.type !== "data") {
      throw new Error("Loader failed");
    }
    expect(await second.deferredPromises?.privateData).toEqual({ title: "Secret 2" });
    expect(JSON.stringify(second.syncData.__furinQueries)).not.toContain("Secret 1");
    expect(publicReads).toBe(1);
    expect(privateReads).toBe(2);
  } finally {
    resetPageCacheAdapter(instance);
    __setDevMode(true);
    clearMixedPublicCache();
    autoInvalidateRegistry.unregisterPath("/isolated-query-cache");
  }
});

test("concurrent cold requests share one public segment load", async () => {
  let publicLoads = 0;
  const route = {
    mode: "ssr",
    path: "/shared-segment.tsx",
    pattern: "/shared-segment",
    routeChain: [],
    page: {
      mode: "isr",
      revalidate: 3600,
      loader: async () => {
        publicLoads += 1;
        await Bun.sleep(20);
        return { title: "Public" };
      },
    },
  } as unknown as ResolvedRoute;
  const context = () =>
    ({
      request: new Request("http://localhost/shared-segment"),
      path: "/shared-segment",
      params: {},
      query: {},
      set: { headers: {} },
    }) as unknown as Context;
  try {
    __setDevMode(false);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => runMixedLoaders(route, context()))
    );
    expect(publicLoads).toBe(1);
    for (const result of results) {
      expect(result.type === "data" && result.syncData.title).toBe("Public");
    }
  } finally {
    __setDevMode(true);
    clearMixedPublicCache();
  }
});

test("PPR request GET dependencies and prop bindings stream before unrelated private fields settle", async () => {
  const fast = Promise.withResolvers<void>();
  const slow = Promise.withResolvers<string>();
  const identity = { id: "board.cards", scope: { boardId: "alpha" }, session: "alice" };
  const api = treaty(
    new Elysia().get("/cards", async ({ set }) => {
      await fast.promise;
      set.headers["x-furin-query"] = JSON.stringify(identity);
      return [{ title: "Private" }];
    })
  ).use(furinSyncClient);
  const route = {
    mode: "isr",
    pattern: "/private-query-test",
    requestKeys: ["privateCards", "alias", "slow"],
    routeChain: [
      {
        requestLoader: () => {
          const read = api.cards.get.live();
          return {
            privateCards: read.then(({ data }) => data),
            alias: read.then(({ data }) => data),
            slow: slow.promise,
          };
        },
      },
    ],
    page: {},
  } as unknown as ResolvedRoute;
  const context = {
    request: new Request("http://localhost/private-query-test"),
    path: "/private-query-test",
    params: {},
    query: {},
    cookie: {},
    set: { headers: {} },
  } as unknown as Context;
  try {
    const result = await withRequestLoaderData(route, context, {
      type: "data",
      syncData: { catalog: "Public" },
      deferredPromises: undefined,
      headers: {},
    });
    expect(result.syncData).toEqual({ catalog: "Public" });
    const parsed = await parseDeferredNdjson(
      createDeferredRouteFrameStream(result.syncData, result.deferredPromises ?? {}),
      undefined
    );
    fast.resolve();
    expect(await parsed.deferredPromises.privateCards).toEqual([{ title: "Private" }]);
    expect(await parsed.deferredPromises.alias).toEqual([{ title: "Private" }]);
    expect(structuredClone(parsed.syncData.__furinQueries)).toMatchObject([
      {
        identity,
        bindings: expect.arrayContaining([
          { source: [], target: ["privateCards"] },
          { source: [], target: ["alias"] },
        ]),
      },
    ]);
    expect(autoInvalidateRegistry.pathsForTags([queryTag(identity)])).toContain(
      "/private-query-test"
    );
  } finally {
    fast.resolve();
    slow.resolve("ready");
    autoInvalidateRegistry.unregisterPath("/private-query-test");
  }
});

test("request GET sessions preserve independent public query seeds", async () => {
  const publicData = { title: "Public" };
  const publicSeed = {
    url: "https://catalog.example/items",
    data: publicData,
    local: false,
    identity: { id: "catalog", scope: {}, session: "anonymous" },
    bindings: [{ source: [], target: ["catalog"] }],
  };
  const api = treaty(
    new Elysia().get("/private", ({ set }) => {
      set.headers["x-furin-query"] = JSON.stringify({ id: "private", scope: {}, session: "alice" });
      return { title: "Private" };
    })
  ).use(furinSyncClient);
  const route = {
    pattern: "/query-sessions",
    requestKeys: [],
    page: {},
    routeChain: [
      {
        requestLoader: async () => {
          await api.private.get.live();
          return {};
        },
      },
    ],
  } as unknown as ResolvedRoute;
  const context = {
    request: new Request("http://localhost/query-sessions"),
    path: "/query-sessions",
    params: {},
    query: {},
    set: { headers: {} },
  } as unknown as Context;
  const cachedPublicData = { catalog: publicData, __furinQueries: [publicSeed] };
  try {
    const result = await withRequestLoaderData(route, context, {
      type: "data",
      syncData: cachedPublicData,
      headers: {},
      deferredPromises: undefined,
    });
    expect(result.syncData.__furinQueries).toEqual(expect.arrayContaining([publicSeed]));
    expect(cachedPublicData.__furinQueries).toEqual([publicSeed]);
    expect(result.syncData).not.toBe(cachedPublicData);
  } finally {
    autoInvalidateRegistry.unregisterPath("/query-sessions");
  }
});

test("a layout whose loader reads a Sync query is never offered for keeping", async () => {
  __setDevMode(true);
  const database = new Database(":memory:");
  migrateSqliteSync(database);
  const app = new Elysia()
    .use(
      furinSync({
        adapter: sqliteSyncAdapter({ database, namespace: "query-loader-keep" }),
        principal: () => "alice",
      })
    )
    .get("/boards/:boardId/cards", () => [{ title: "From the layout" }]);
  const api = treaty(app).use(furinSyncClient);
  const layout = (loader: () => Promise<object>) => ({
    __type: "FURIN_ROUTE",
    loader,
    mode: "ssr",
    staleTime: 60_000,
  });
  const route = {
    layouts: [{ path: "/board/route.tsx", pattern: "/board" }],
    mode: "ssr",
    page: { loader: () => ({}) },
    pattern: "/board/alpha",
    routeChain: [
      layout(() => Promise.resolve({ user: "ada" })),
      layout(async () => ({
        cards: (await api.boards({ boardId: "alpha" }).cards.get.live()).data,
      })),
      { __type: "FURIN_ROUTE" },
    ],
  } as unknown as ResolvedRoute;
  const context = {
    request: new Request("http://localhost/board/alpha"),
    path: "/board/alpha",
    params: {},
    query: {},
    set: { headers: {} },
  } as unknown as Context;

  const result = await runNavigationLoaders(route, context, new Set());

  if (result.type !== "data") {
    throw new Error("Loader failed");
  }
  const [root, board] = result.syncData.__furinMatches as SerializedRouteMatch[];
  expect(root).toMatchObject({ keep: { staleTime: 60_000 } });
  expect(board).toEqual({ fields: { cards: "cards" }, status: "success" });
});
