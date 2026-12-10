import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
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
const site = (host: string) => host.replace(WWW, "");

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
