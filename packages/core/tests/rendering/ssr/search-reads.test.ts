import { expect, test } from "bun:test";
import { t } from "elysia";
import { layoutKeepToken } from "../../../src/server/render/layout-keep.ts";
import {
  runLoaders,
  runNavigationLoaders,
  runPublicLoaders,
  runRouteLoaders,
} from "../../../src/server/render/loaders.ts";
import { clearMixedPublicCache } from "../../../src/server/render/mixed-cache.ts";
import type { ResolvedRoute } from "../../../src/server/router/types.ts";
import { defer } from "../../../src/shared/defer.ts";
import type { SearchParamsInput } from "../../../src/shared/search-params.ts";
import { SEARCH_READS_KEY } from "../../../src/shared/search-reads.ts";
import { createMockLoaderContext } from "../../support/loader-context.ts";

type QueryLoader = (context: { query: SearchParamsInput }) => unknown;

function routeWith(layoutLoader: QueryLoader | undefined, pageLoader: QueryLoader): ResolvedRoute {
  return {
    mode: "ssr",
    page: { loader: pageLoader },
    path: "/products.tsx",
    pattern: "/products",
    routeChain: [{ loader: layoutLoader }],
  } as unknown as ResolvedRoute;
}

async function syncDataOf(
  route: ResolvedRoute,
  query: { [param: string]: string },
  run: typeof runLoaders
) {
  const result = await run(route, createMockLoaderContext({ path: "/products", query }));
  if (result.type !== "data") {
    throw new Error(`Loaders failed: ${result.type}`, {
      cause: result.type === "error" ? result.error : undefined,
    });
  }
  return result.syncData;
}

test("the payload lists the query params the layout and page loaders read", async () => {
  const route = routeWith(
    ({ query }) => ({ theme: query.theme }),
    ({ query }) => ({ items: [query.category, query.page] })
  );
  const data = await syncDataOf(route, { category: "a", edit: "7", theme: "dark" }, runLoaders);
  expect(data[SEARCH_READS_KEY]).toEqual(["theme", "category", "page"]);
  expect(data.query).toEqual({ category: "a", edit: "7", theme: "dark" });
});

test("a layout served from the mixed public cache still lists the params it read", async () => {
  clearMixedPublicCache();
  let layoutRuns = 0;
  const route = {
    ...routeWith(undefined, ({ query }) => ({ items: [query.category] })),
    routeChain: [
      {
        __type: "FURIN_ROUTE",
        loader: ({ query }: { query: SearchParamsInput }) => {
          layoutRuns += 1;
          return { theme: query.theme ?? "light" };
        },
        mode: "ssg",
      },
    ],
    segmentBoundaries: [],
  } as unknown as ResolvedRoute;
  for (const category of ["a", "b"]) {
    // biome-ignore lint/performance/noAwaitInLoops: the second request must read the first one's cache entry.
    const data = await syncDataOf(route, { category }, runRouteLoaders);
    expect(data[SEARCH_READS_KEY]).toEqual(["theme", "category"]);
  }
  expect(layoutRuns).toBe(1);
  clearMixedPublicCache();
});

test("a loader that enumerates the query depends on every param", async () => {
  const route = routeWith(undefined, ({ query }) => ({ filters: { ...query } }));
  const data = await syncDataOf(route, { category: "a" }, runLoaders);
  expect(data).not.toHaveProperty(SEARCH_READS_KEY);
});

test("a route with a requestLoader depends on every param", async () => {
  const route = {
    ...routeWith(undefined, ({ query }) => ({ items: [query.category] })),
    requestKeys: ["viewer"],
    routeChain: [{ __type: "FURIN_ROUTE", requestLoader: () => ({ viewer: "alice" }) }],
    segmentBoundaries: [],
  } as unknown as ResolvedRoute;
  const data = await syncDataOf(route, { category: "a" }, runPublicLoaders);
  expect(data).not.toHaveProperty(SEARCH_READS_KEY);
});

test("a layout kept without running lists the params its token names", async () => {
  const route = {
    ...routeWith(undefined, ({ query }) => ({ items: [query.category] })),
    routeChain: [
      {
        __type: "FURIN_ROUTE",
        loader: ({ query }: { query: SearchParamsInput }) => ({ theme: query.theme }),
        staleTime: 60_000,
      },
    ],
    layouts: [],
    segmentBoundaries: [],
  } as unknown as ResolvedRoute;
  const ctx = createMockLoaderContext({ path: "/products", query: { category: "a" } });
  const keep = new Set([layoutKeepToken(route, 0, ctx, ["theme"])]);
  const result = await runNavigationLoaders(route, ctx, keep);
  if (result.type !== "data") {
    throw new Error(`Loaders failed: ${result.type}`);
  }
  expect(result.syncData).not.toHaveProperty("theme");
  expect(result.syncData[SEARCH_READS_KEY]).toEqual(["theme", "category"]);
});

test("deferred data delivers the params read once every deferred field settled", async () => {
  const route = routeWith(undefined, ({ query }) =>
    defer({
      category: query.category,
      reviews: (async () => {
        await Bun.sleep(1);
        return [query.sort];
      })(),
    })
  );
  const result = await runLoaders(
    route,
    createMockLoaderContext({ path: "/products", query: { category: "a", sort: "new" } })
  );
  if (result.type !== "data") {
    throw new Error(`Loaders failed: ${result.type}`);
  }
  expect(result.syncData).not.toHaveProperty(SEARCH_READS_KEY);
  expect(await result.deferredPromises?.[SEARCH_READS_KEY]).toEqual(["category", "sort"]);
});

test("an own-property check on the query counts as a read", async () => {
  const route = routeWith(undefined, ({ query }) => ({ paged: Object.hasOwn(query, "page") }));
  const data = await syncDataOf(route, { category: "a" }, runLoaders);
  expect(data[SEARCH_READS_KEY]).toEqual(["page"]);
});

test("search read from the request URL is not tracked: loaders read it from query", async () => {
  const route = {
    ...routeWith(undefined, () => ({})),
    page: {
      loader: ({ request }: { request: Request }) => ({
        page: new URL(request.url).searchParams.get("page"),
      }),
    },
  } as unknown as ResolvedRoute;
  const data = await syncDataOf(route, { category: "a" }, runLoaders);
  expect(data[SEARCH_READS_KEY]).toEqual([]);
});

test("reads of params a closed query schema drops are not published", async () => {
  const pageLoader: QueryLoader = ({ query }) => ({ items: [query.category, query.preview] });
  const withSchema = (query: unknown) =>
    ({ ...routeWith(undefined, pageLoader), routeChain: [{ query }] }) as unknown as ResolvedRoute;
  const closed = await syncDataOf(
    withSchema(t.Object({ category: t.String() })),
    { category: "a" },
    runLoaders
  );
  expect(closed[SEARCH_READS_KEY]).toEqual(["category"]);
  const open = await syncDataOf(
    withSchema(t.Object({ category: t.String() }, { additionalProperties: true })),
    { category: "a" },
    runLoaders
  );
  expect(open[SEARCH_READS_KEY]).toEqual(["category", "preview"]);
});

test("object rest on the loader context keeps the context fields", async () => {
  const route = {
    ...routeWith(undefined, () => ({})),
    page: {
      loader: ({ query, ...context }: { path: string; query: SearchParamsInput }) => ({
        category: query.category,
        seen: context.path,
      }),
    },
  } as unknown as ResolvedRoute;
  const data = await syncDataOf(route, { category: "a" }, runLoaders);
  expect(data.seen).toBe("/products");
  expect(data[SEARCH_READS_KEY]).toEqual(["category"]);
});

test("a loader that returns the query, even nested, depends on every param", async () => {
  const flat = routeWith(undefined, ({ query }) => ({ filters: query }));
  expect(await syncDataOf(flat, { category: "a" }, runLoaders)).not.toHaveProperty(
    SEARCH_READS_KEY
  );
  const nested = routeWith(undefined, ({ query }) => ({ views: [{ filters: query }] }));
  expect(await syncDataOf(nested, { category: "a" }, runLoaders)).not.toHaveProperty(
    SEARCH_READS_KEY
  );
});

test("deferred data that resolves to the query depends on every param", async () => {
  const route = routeWith(undefined, ({ query }) =>
    defer({
      filters: (async () => {
        await Bun.sleep(1);
        return query;
      })(),
    })
  );
  const result = await runLoaders(
    route,
    createMockLoaderContext({ path: "/products", query: { category: "a" } })
  );
  if (result.type !== "data") {
    throw new Error(`Loaders failed: ${result.type}`);
  }
  expect(await result.deferredPromises?.[SEARCH_READS_KEY]).toBeUndefined();
});

test("a plain promise in loader data depends on every param", async () => {
  const route = routeWith(undefined, ({ query }) => ({
    filters: Promise.resolve({ current: query }),
  }));
  expect(await syncDataOf(route, { category: "a" }, runLoaders)).not.toHaveProperty(
    SEARCH_READS_KEY
  );
});
