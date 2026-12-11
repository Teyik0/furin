import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { type AnyElysia, Elysia, t } from "elysia";
import {
  defineRootRoute,
  defineRoute,
  HeadContent,
  revalidateTag,
  Scripts,
} from "../../../src/furin.ts";
import { getAutoInvalidateRegistry } from "../../../src/server/auto-invalidate/registry.ts";
import { __resetCacheState, revalidatePath } from "../../../src/server/cache/index.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { collectPrerenders } from "../../../src/server/prerender.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionApp } from "../../support/production-app.ts";

// One deployment serving two shops, one per host, on the same paths.

const originalDevMode = IS_DEV;
const root = defineRootRoute()
  .config({ mode: "ssr" })
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  ));
const WWW = /^www\./;
const site = { key: (host: string) => host.replace(WWW, "") };

beforeAll(() => {
  __setDevMode(false);
  __resetCacheState();
});

afterEach(() => {
  __resetCacheState();
  __resetCompileContext();
  __clearInstanceRegistry();
});

afterAll(() => {
  __setDevMode(originalDevMode);
});

test("an ISR page is cached per site, and its loader reads the site", async () => {
  let loaderCalls = 0;
  const page = defineRoute("/")
    .config({ mode: "isr", revalidate: 60 })
    .loader((context) => {
      loaderCalls += 1;
      return { shop: (context as unknown as { site: string }).site };
    })
    .page(({ shop }) => <main>shop:{shop}</main>);
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pages: [{ pattern: "/products", route: page }],
    root,
    site,
  });
  const get = (url: string) => app.handle(new Request(url)).then((response) => response.text());

  expect(await get("http://shop-a.example/products")).toContain("shop:<!-- -->shop-a.example");
  expect(await get("http://shop-b.example/products")).toContain("shop:<!-- -->shop-b.example");
  // www. maps to the same site: served from its cache entry.
  expect(await get("http://www.shop-a.example/products")).toContain("shop:<!-- -->shop-a.example");
  expect(loaderCalls).toBe(2);
});

test("revalidatePath() drops the path for every site", async () => {
  let loaderCalls = 0;
  const page = defineRoute("/")
    .config({ mode: "isr", revalidate: 60 })
    .loader(() => {
      loaderCalls += 1;
      return {};
    })
    .page(() => <main>products</main>);
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pages: [{ pattern: "/products", route: page }],
    root,
    site,
  });
  const visitBoth = async () => {
    await app.handle(new Request("http://shop-a.example/products"));
    await app.handle(new Request("http://shop-b.example/products"));
  };
  await visitBoth();

  expect(await revalidatePath("/products", "page")).toBe(true);
  await visitBoth();

  expect(loaderCalls).toBe(4);
});

test("without site, a cached page is shared by every host", async () => {
  let loaderCalls = 0;
  const page = defineRoute("/")
    .config({ mode: "isr", revalidate: 60 })
    .loader(() => {
      loaderCalls += 1;
      return { render: loaderCalls };
    })
    .page(({ render }) => <main>render:{render}</main>);
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pages: [{ pattern: "/products", route: page }],
    root,
  });

  await app.handle(new Request("http://shop-a.example/products"));
  await app.handle(new Request("http://shop-b.example/products"));

  expect(loaderCalls).toBe(1);
});

test("an SSG page renders on demand and is cached per site, navigation data included", async () => {
  let loaderCalls = 0;
  const page = defineRoute("/")
    .config({ mode: "ssg" })
    .loader((context) => {
      loaderCalls += 1;
      return { shop: (context as unknown as { site: string }).site };
    })
    .page(({ shop }) => <main>shop:{shop}</main>);
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pages: [{ pattern: "/about", route: page }],
    root,
    site,
  });
  const get = (url: string) => app.handle(new Request(url)).then((response) => response.text());

  expect(await get("http://shop-a.example/about")).toContain("shop:<!-- -->shop-a.example");
  expect(await get("http://shop-b.example/about")).toContain("shop:<!-- -->shop-b.example");
  expect(await get("http://shop-b.example/about?_furin=data")).toContain("shop-b.example");
  expect(await get("http://shop-a.example/about")).toContain("shop:<!-- -->shop-a.example");
  expect(loaderCalls).toBe(2);
});

test("the build prerenders nothing for a site mount: no site is known before a request", async () => {
  let loaderCalls = 0;
  const page = defineRoute("/")
    .config({ mode: "ssg" })
    .loader(() => {
      loaderCalls += 1;
      return {};
    })
    .page(() => <main>about</main>);
  await mountProductionApp({
    buildId: "build-1",
    pages: [{ pattern: "/about", route: page }],
    root,
    site,
  });

  const [prerender] = await collectPrerenders(true);

  expect(prerender).toMatchObject({ paths: [], ssg: {}, staticParams: {} });
  expect(loaderCalls).toBe(0);
});

test("a request takes its site from the mount that owns it, whatever the mount order", async () => {
  const shopSites: string[] = [];
  const admin = defineRoute("/")
    .config({ mode: "isr", revalidate: 60 })
    .loader((context) => {
      shopSites.push((context as unknown as { site: string }).site);
      return {};
    })
    .page(() => <main>admin</main>);
  const home = defineRoute("/")
    .config({ mode: "ssr" })
    .page(() => <main>home</main>);
  const mountAdmin = () =>
    mountProductionApp({
      buildId: "build-1",
      pages: [{ pattern: "/products", route: admin }],
      prefix: "/admin",
      root,
      site,
    });
  const mountRoot = () =>
    mountProductionApp({
      buildId: "build-1",
      pages: [{ pattern: "/", route: home }],
      root,
      site: { key: () => "shared-root" },
    });

  const visitAdmin = async (first: AnyElysia, second: AnyElysia) => {
    const app = new Elysia().use(first).use(second);
    await app.handle(new Request("http://shop-a.example/admin/products"));
    await app.handle(new Request("http://shop-b.example/admin/products"));
    __resetCacheState();
    __resetCompileContext();
    __clearInstanceRegistry();
  };
  await visitAdmin((await mountAdmin()).app, (await mountRoot()).app);
  await visitAdmin((await mountRoot()).app, (await mountAdmin()).app);

  expect(shopSites).toEqual([
    "shop-a.example",
    "shop-b.example",
    "shop-a.example",
    "shop-b.example",
  ]);
});

test("each site resolves its own staticParams() from its own parent data", async () => {
  const shop = defineRoute("/shop")
    .config({ mode: "ssg" })
    .loader((context) => ({
      slugs: (context as unknown as { site: string }).site === "shop-a.example" ? ["a"] : ["b"],
    }))
    .layout(({ children }) => <section>{children}</section>);
  const product = defineRoute("/shop/:slug")
    .config({ dynamicParams: false, mode: "ssg", params: t.Object({ slug: t.String() }) })
    .staticParams(async (context) =>
      (await (context as unknown as { slugs: Promise<string[]> }).slugs).map((slug) => ({ slug }))
    )
    .page(() => <main>product</main>);
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pages: [{ layout: { route: shop, segment: "shop" }, pattern: "/shop/:slug", route: product }],
    root,
    site,
  });
  const status = (url: string) => app.handle(new Request(url)).then((response) => response.status);

  expect(await status("http://shop-a.example/shop/a")).toBe(200);
  expect(await status("http://shop-b.example/shop/b")).toBe(200);
  expect(await status("http://shop-b.example/shop/a")).toBe(404);
});

test("a PPR shell registers its tags once per site", async () => {
  const shell = defineRoute("/")
    .config({ mode: "isr", revalidate: 60, tags: ["catalog"] })
    .requestLoader(() => ({ user: "alice" }))
    .loader(() => ({ title: "catalog" }))
    .page(({ title }) => <main>{title}</main>);
  const { app, instance } = await mountProductionApp({
    buildId: "build-1",
    pages: [{ pattern: "/catalog", requestKeys: ["user"], route: shell }],
    root,
    site,
  });

  await app.handle(new Request("http://shop-a.example/catalog"));
  await app.handle(new Request("http://shop-b.example/catalog"));

  expect([...getAutoInvalidateRegistry(instance).pathsForTags(["catalog"])].toSorted()).toEqual([
    "/catalog#shop-a.example",
    "/catalog#shop-b.example",
  ]);
});

test("live navigation data carries the route's tags", async () => {
  let loaderCalls = 0;
  const page = defineRoute("/")
    .config({ mode: "ssg", tags: ["catalog"] })
    .loader(() => {
      loaderCalls += 1;
      if (loaderCalls === 1) {
        throw new Error("transient");
      }
      return {};
    })
    .page(() => <main>catalog</main>);
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pages: [{ pattern: "/catalog", route: page }],
    root,
    site,
  });

  const response = await app.handle(new Request("http://shop-a.example/catalog?_furin=data"));

  expect(response.headers.get("cache-control")).toContain("s-maxage");
  expect(response.headers.get("cache-tag")).toBe("/catalog,catalog");
});

test("site data without a cache tag is rejected: nothing could ever refresh it", async () => {
  let resolved = 0;
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .loader(() => ({}))
    .page(() => <main>products</main>);
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pages: [{ pattern: "/products", route: page }],
    root,
    site: {
      key: (host) => host,
      resolve: () => {
        resolved += 1;
        return Promise.resolve({ name: "Shop A" });
      },
      tags: () => [],
    },
  });

  const response = await app.handle(new Request("http://shop-a.example/products"));

  expect(response.status).toBe(500);
  expect(resolved).toBe(0);
});

test("two applications on the same prefix keep their own site data for one host", async () => {
  const mountShop = (name: string) =>
    mountProductionApp({
      buildId: "build-1",
      pages: [
        {
          pattern: "/products",
          route: defineRoute("/")
            .config({ mode: "ssr" })
            .loader((context) => ({
              shop: (context as unknown as { siteData: { name: string } }).siteData.name,
            }))
            .page(({ shop }) => <main>shop:{shop}</main>),
        },
      ],
      root,
      site: {
        key: (host) => host,
        resolve: () => Promise.resolve({ name }),
        tags: ({ site: host }) => [`host:${host}`],
      },
    });
  const first = await mountShop("first");
  const second = await mountShop("second");
  const get = (app: AnyElysia) =>
    app.handle(new Request("http://shop-a.example/products")).then((response) => response.text());

  expect(await get(first.app)).toContain("shop:<!-- -->first");
  expect(await get(second.app)).toContain("shop:<!-- -->second");
});

async function gatedSite() {
  const gate = Promise.withResolvers<void>();
  let resolved = 0;
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pages: [
      {
        pattern: "/products",
        route: defineRoute("/")
          .config({ mode: "ssr" })
          .loader(() => ({}))
          .page(() => <main>products</main>),
      },
    ],
    root,
    site: {
      key: (host) => host,
      resolve: async () => {
        resolved += 1;
        await gate.promise;
        return { name: "Shop A" };
      },
      tags: ({ site: host }) => [`host:${host}`],
    },
  });
  const get = () => app.handle(new Request("http://shop-a.example/products"));
  const first = get();
  while (resolved === 0) {
    // biome-ignore lint/performance/noAwaitInLoops: waits for the first resolution to start.
    await Bun.sleep(1);
  }
  return { first, gate, get, resolutions: () => resolved };
}

test("revalidating another site's tag keeps a site's running resolution shared", async () => {
  const { first, gate, get, resolutions } = await gatedSite();

  await revalidateTag("host:shop-b.example");
  const second = get();
  gate.resolve();
  await Promise.all([first, second]);

  expect(resolutions()).toBe(1);
});

test("revalidating a site's tag while it resolves leaves that stale data uncached", async () => {
  const { first, gate, get, resolutions } = await gatedSite();

  await revalidateTag("host:shop-a.example");
  gate.resolve();
  await first;
  await get();

  expect(resolutions()).toBe(2);
});

test("a requestLoader field named siteData is rejected: loaders read the site's data under it", async () => {
  const page = defineRoute("/")
    .config({ mode: "isr", revalidate: 60 })
    .requestLoader(() => ({ siteData: "mine" }))
    .page(() => <main>catalog</main>);
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pages: [{ pattern: "/catalog", requestKeys: ["siteData"], route: page }],
    root,
    site: {
      key: (host) => host,
      resolve: () => Promise.resolve({ name: "Shop A" }),
      tags: ({ site: host }) => [`host:${host}`],
    },
  });

  const response = await app.handle(new Request("http://shop-a.example/catalog"));

  // Like any reserved request field, its deferred value rejects.
  expect(await response.text()).toContain(
    String.raw`\"key\":\"siteData\",\"type\":\"defer-reject\"`
  );
});
