import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  defineRootRoute,
  defineRoute,
  HeadContent,
  notFound,
  Scripts,
} from "../../../src/furin.ts";
import { revalidateTag } from "../../../src/server/auto-invalidate/index.ts";
import { __resetCacheState, revalidatePath } from "../../../src/server/cache/index.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { renderSsgSnapshot } from "../../../src/server/prerender.ts";
import { adaptDefinedLayout, adaptDefinedPage } from "../../../src/server/router/defined-route.ts";
import type { ResolvedRoute, RootLayout } from "../../../src/server/router/types.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { collectRouteChainFromRoute } from "../../../src/shared/utils/index.ts";
import { mountProductionApp, type ProductionPage } from "../../support/production-app.ts";

const originalDevMode = IS_DEV;
const rootTerminal = defineRootRoute()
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
const root = {
  path: "/root.tsx",
  route: adaptDefinedLayout(rootTerminal, undefined),
} satisfies RootLayout;

function resolveRoute(terminal: Parameters<typeof adaptDefinedPage>[0]): ResolvedRoute {
  const page = adaptDefinedPage(terminal, root.route);
  return {
    mode: page.mode ?? "ssr",
    page,
    path: "/catalog.tsx",
    pattern: "/catalog",
    routeChain: collectRouteChainFromRoute(page._route),
    layouts: [],
    segmentBoundaries: [],
  };
}

beforeAll(() => __setDevMode(false));
afterEach(() => {
  __resetCacheState();
  __resetCompileContext();
});

async function mountCatalog(page: Omit<ProductionPage, "pattern">) {
  const { app } = await mountProductionApp({
    buildId: "build",
    pages: [{ ...page, pattern: "/catalog" }],
    root: rootTerminal,
  });
  return app;
}
afterAll(() => __setDevMode(originalDevMode));

test("SSG invalidation during the first render prevents caching old data", async () => {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let loaderCalls = 0;
  const terminal = defineRoute("/terminal")
    .config({ mode: "ssg" })
    .loader(async () => {
      loaderCalls += 1;
      started.resolve();
      await gate.promise;
      return { value: "old" };
    })
    .page(({ value }) => <main>{value}</main>);
  const app = await mountCatalog({ route: terminal });
  const first = app.handle(new Request("http://localhost/catalog"));
  await started.promise;
  await revalidatePath("/catalog", "page");
  gate.resolve();
  const response = await first;

  expect(response.headers.get("cache-control")).toBe("no-store");
  await app.handle(new Request("http://localhost/catalog"));
  expect(loaderCalls).toBe(2);
});

type CatalogLoader = () => Promise<{ value: string }>;

const mixedRoot = defineRootRoute()
  .config({ mode: "ssr" })
  .loader(() => ({ session: "alice" }))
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

const taggedPages = {
  ISR: {
    page: (load: CatalogLoader) => ({
      route: defineRoute("/terminal")
        .config({ mode: "isr", revalidate: 60, tags: ["catalog"] })
        .loader(load)
        .page(({ value }) => <main>{value}</main>),
    }),
    root: rootTerminal,
  },
  SSG: {
    page: (load: CatalogLoader) => ({
      route: defineRoute("/terminal")
        .config({ mode: "ssg", tags: ["catalog"] })
        .loader(load)
        .page(({ value }) => <main>{value}</main>),
    }),
    root: rootTerminal,
  },
  PPR: {
    page: (load: CatalogLoader) => ({
      requestKeys: ["user"],
      route: defineRoute("/terminal")
        .config({ mode: "ssg", tags: ["catalog"] })
        .requestLoader(() => ({ user: "alice" }))
        .loader(load)
        .page(({ value }) => <main>{value}</main>),
    }),
    root: rootTerminal,
  },
  "mixed-mode": {
    page: (load: CatalogLoader) => ({
      route: defineRoute("/terminal")
        .config({ mode: "isr", revalidate: 60, tags: ["catalog"] })
        .loader(load)
        .page(({ value }) => <main>{value}</main>),
    }),
    root: mixedRoot,
  },
};

test.each(["ISR", "SSG", "PPR", "mixed-mode"] as const)(
  "%s tag invalidation during the first render prevents caching old data",
  async (kind) => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let value = "old";
    let loaderCalls = 0;
    const { page, root: layout } = taggedPages[kind];
    const { app } = await mountProductionApp({
      buildId: "build",
      pages: [
        {
          ...page(async () => {
            loaderCalls += 1;
            const read = value;
            if (loaderCalls === 1) {
              started.resolve();
              await gate.promise;
            }
            return { value: read };
          }),
          pattern: "/catalog",
        },
      ],
      root: layout,
    });
    const first = app.handle(new Request("http://localhost/catalog"));
    await started.promise;
    value = "new";
    await revalidateTag("catalog");
    gate.resolve();
    const response = await first;
    expect(response.headers.get("cache-control")).toContain("no-store");
    await response.text();

    const next = await (await app.handle(new Request("http://localhost/catalog"))).text();
    expect(next).toContain("new");
    expect(loaderCalls).toBe(2);
  }
);

test("concurrent cold ISR requests share one render", async () => {
  let loaderCalls = 0;
  const terminal = defineRoute("/terminal")
    .config({ mode: "isr", revalidate: 60 })
    .loader(async () => {
      loaderCalls += 1;
      await Bun.sleep(20);
      return { value: "rendered" };
    })
    .page(({ value }) => <main>{value}</main>);
  const app = await mountCatalog({ route: terminal });
  const responses = await Promise.all(
    Array.from({ length: 50 }, () => app.handle(new Request("http://localhost/catalog")))
  );

  expect(loaderCalls).toBe(1);
  const bodies = await Promise.all(responses.map((response) => response.text()));
  for (const body of bodies) {
    expect(body).toContain("rendered");
  }
});

test("a request waits for a hung concurrent render no longer than the render lease", async () => {
  const hung = Promise.withResolvers<{ value: string }>();
  let loaderCalls = 0;
  const terminal = defineRoute("/terminal")
    .config({ mode: "isr", revalidate: 60 })
    .loader(() => {
      loaderCalls += 1;
      return loaderCalls === 1 ? hung.promise : { value: "rendered" };
    })
    .page(({ value }) => <main>{value}</main>);
  const app = await mountCatalog({ route: terminal });
  const originalSetTimeout = globalThis.setTimeout;
  const leaseTimers: (() => void)[] = [];
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    if (delay === 30_000) {
      leaseTimers.push(callback);
    }
    return originalSetTimeout(callback, delay);
  }) as typeof setTimeout;
  try {
    const leader = app.handle(new Request("http://localhost/catalog"));
    await Bun.sleep(10);
    const follower = app.handle(new Request("http://localhost/catalog"));
    await Bun.sleep(10);
    for (const fire of leaseTimers) {
      fire();
    }
    const settled = await Promise.race([
      follower.then((response) => response.text()),
      Bun.sleep(1000).then(() => "still waiting"),
    ]);
    expect(settled).toContain("rendered");
    hung.resolve({ value: "late" });
    await leader;
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    hung.resolve({ value: "late" });
  }
});

test("concurrent cold SSG requests share one render", async () => {
  let loaderCalls = 0;
  const terminal = defineRoute("/terminal")
    .config({ mode: "ssg" })
    .loader(async () => {
      loaderCalls += 1;
      await Bun.sleep(20);
      return { value: "rendered" };
    })
    .page(({ value }) => <main>{value}</main>);
  const app = await mountCatalog({ route: terminal });
  const responses = await Promise.all(
    Array.from({ length: 50 }, () => app.handle(new Request("http://localhost/catalog")))
  );

  expect(loaderCalls).toBe(1);
  const bodies = await Promise.all(responses.map((response) => response.text()));
  for (const body of bodies) {
    expect(body).toContain("rendered");
  }
});

test("SSG responses tag the path and the route tags", async () => {
  const terminal = defineRoute("/terminal")
    .config({ mode: "ssg", tags: ["catalog"] })
    .page(() => <main>catalog</main>);
  const app = await mountCatalog({ route: terminal });
  const response = await app.handle(new Request("http://localhost/catalog"));

  expect(response.headers.get("cache-tag")).toBe("/catalog,catalog");
  const data = await app.handle(new Request("http://localhost/catalog?_furin=data"));
  expect(data.headers.get("cache-tag")).toBe("/catalog,catalog");
});

test("PPR invalidation during the first render prevents caching the old shell", async () => {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let loaderCalls = 0;
  const terminal = defineRoute("/terminal")
    .config({ mode: "ssg" })
    .requestLoader(() => ({ user: "alice" }))
    .loader(async () => {
      loaderCalls += 1;
      started.resolve();
      await gate.promise;
      return { value: "old" };
    })
    .page(({ value }) => <main>{value}</main>);
  const app = await mountCatalog({ requestKeys: ["user"], route: terminal });
  const first = app.handle(new Request("http://localhost/catalog"));
  await started.promise;
  await revalidatePath("/", "layout");
  gate.resolve();
  await (await first).text();

  await (await app.handle(new Request("http://localhost/catalog"))).text();
  expect(loaderCalls).toBe(2);
});

test("SSG shell failures return 500 without caching the error page", async () => {
  let renders = 0;
  const terminal = defineRoute("/terminal")
    .config({ mode: "ssg" })
    .loader(() => ({}))
    .page(() => {
      renders += 1;
      if (renders === 1) {
        throw new Error("SSG shell failed");
      }
      return <main>recovered</main>;
    });
  const app = await mountCatalog({ route: terminal });
  const failed = await app.handle(new Request("http://localhost/catalog"));

  expect(failed.status).toBe(500);
  expect(failed.headers.get("cache-control")).toBe("no-store");
  const recovered = await app.handle(new Request("http://localhost/catalog"));
  expect(recovered.status).toBe(200);
  expect(await recovered.text()).toContain("recovered");
});

test("SSG build prerendering rejects a failed React shell", async () => {
  const terminal = defineRoute("/terminal")
    .config({ mode: "ssg" })
    .staticParams(() => [{}])
    .loader(() => ({}))
    .page(() => {
      throw new Error("SSG build shell failed");
    });

  await expect(
    renderSsgSnapshot([resolveRoute(terminal)], root, "http://localhost")
  ).rejects.toThrow("HTTP 500");
});

test("SSG build prerendering keeps a notFound page and its 404 status", async () => {
  const terminal = defineRoute("/terminal")
    .config({ mode: "ssg" })
    .staticParams(() => [{}])
    .loader(() => notFound(undefined))
    .page(() => <main>Catalog</main>);
  const missingRoot: RootLayout = {
    ...root,
    notFound: () => <main>Missing catalog</main>,
  };

  const snapshot = await renderSsgSnapshot(
    [resolveRoute(terminal)],
    missingRoot,
    "http://localhost"
  );

  expect(Object.keys(snapshot)).toEqual(["/catalog"]);
  expect(snapshot["/catalog"]).toMatchObject({
    html: expect.stringContaining("Missing catalog"),
    status: 404,
  });
});

test("SSG cache snapshots skip staticParams paths owned by a more specific route", async () => {
  const about = defineRoute("/about")
    .config({ mode: "ssg" })
    .loader(() => ({ owner: "static-about" }))
    .page(({ owner }) => <main>{owner}</main>);
  const slug = defineRoute("/slug")
    .config({ mode: "ssg" })
    .staticParams(() => [{ slug: "about" }, { slug: "other" }])
    .loader(({ params }) => ({ owner: `slug-${(params as { slug: string }).slug}` }))
    .page(({ owner }) => <main>{owner}</main>);
  const routes = [
    { ...resolveRoute(slug), path: "/[slug].tsx", pattern: "/:slug" },
    { ...resolveRoute(about), path: "/about.tsx", pattern: "/about" },
  ];

  const snapshot = await renderSsgSnapshot(routes, root, "http://localhost");

  expect(Object.keys(snapshot)).toEqual(["/other"]);
});
