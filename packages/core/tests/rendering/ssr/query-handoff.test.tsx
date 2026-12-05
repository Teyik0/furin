import { afterEach, beforeEach, expect, test } from "bun:test";
import { treaty } from "@elysia/eden";
import { Elysia } from "elysia";
import { Suspense } from "react";
import type { ClientRoute } from "../../../src/client/router/index.ts";
import { furinSync, useInfiniteQuery, useQuery } from "../../../src/client.ts";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { Await } from "../../../src/shared/await.tsx";
import { defer } from "../../../src/shared/defer.ts";
import { installDom, resetDomState, uninstallDom } from "../../support/dom.ts";
import { mountProductionApp } from "../../support/production-app.ts";
import { loadInitialMatch, renderRouter } from "../../support/router.ts";

let previousDevMode: boolean;
beforeEach(() => {
  previousDevMode = IS_DEV;
  __setDevMode(false);
});
afterEach(() => {
  __resetCompileContext();
  __setDevMode(previousDevMode);
});

const layout = defineRootRoute()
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

const PRODUCTS_QUERY = { query: { stock: "low" } };

const DASHBOARD_PATTERN = /^\/dashboard$/;
const DOCUMENT_BODY = /<body>([\s\S]*)<\/body>/;

function productsApi() {
  const reads: (string | null)[] = [];
  const app = new Elysia().get("/products", ({ request }) => {
    reads.push(request.headers.get("cookie"));
    return [{ name: "Saffron" }];
  });
  return { api: treaty(app).use(furinSync), app, reads };
}

/** The rendered markup, without the hydration payload scripts and route frames. */
function markup(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<template[\s\S]*?<\/template>/g, "");
}

async function render(page: Parameters<typeof mountProductionApp>[0]["pages"][number]["route"]) {
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/dashboard", route: page }],
    root: layout,
  });
  const response = await app.handle(
    new Request("http://localhost/dashboard", { headers: { cookie: "session=alice-secret" } })
  );
  return response.text();
}

test("useQuery renders a loader's live read in the server HTML", async () => {
  const { api, reads } = productsApi();
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "ssr" })
    .loader(async () => ({ products: (await api.products.get.live(PRODUCTS_QUERY)).data }))
    .page(() => <LowStock />);

  const html = await render(page);

  expect(markup(html)).toContain("<p>Saffron</p>");
  expect(reads).toHaveLength(1);
});

test("useQuery renders a deferred loader read the loader did not return", async () => {
  const { api, reads } = productsApi();
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "ssr" })
    .loader(() =>
      defer({
        lowStock: (async () => {
          const { error } = await api.products.get.live(PRODUCTS_QUERY);
          if (error) {
            throw error;
          }
        })(),
      })
    )
    .page(({ lowStock }) => (
      <Suspense fallback={<p>fallback</p>}>
        <Await resolve={lowStock}>{() => <LowStock />}</Await>
      </Suspense>
    ));

  const html = await render(page);

  expect(markup(html)).toContain("<p>Saffron</p>");
  expect(reads).toHaveLength(1);
});

test("a read one server consumer rendered before it loaded renders as not loaded everywhere", async () => {
  const shellRendered = Promise.withResolvers<void>();
  const gatedApp = new Elysia().get("/products", async () => {
    await shellRendered.promise;
    return [{ name: "Saffron" }];
  });
  const api = treaty(gatedApp).use(furinSync);
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  function ReleaseRead() {
    shellRendered.resolve();
    return null;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "ssr" })
    .loader(() =>
      defer({
        lowStock: (async () => {
          await api.products.get.live(PRODUCTS_QUERY);
        })(),
      })
    )
    .page(({ lowStock }) => (
      <>
        <LowStock />
        <ReleaseRead />
        <Suspense fallback={<p>fallback</p>}>
          <Await resolve={lowStock}>{() => <LowStock />}</Await>
        </Suspense>
      </>
    ));

  const html = await render(page);

  // Both consumers hydrate as the server rendered them, then the browser fetches.
  expect(markup(html).match(/<p>skeleton<\/p>/g)).toHaveLength(2);
  expect(html).not.toContain("Saffron");
  expect(html).not.toContain("data-furin-queries");
});

test("a loader read forwarding the page cookie shares the entry of a read without headers", async () => {
  const { api, reads } = productsApi();
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "ssr" })
    .loader(({ headers: { cookie } }) =>
      defer({
        lowStock: (async () => {
          const { error } = await api.products.get.live({ ...PRODUCTS_QUERY, headers: { cookie } });
          if (error) {
            throw error;
          }
        })(),
      })
    )
    .page(({ lowStock }) => (
      <Suspense fallback={<p>fallback</p>}>
        <Await resolve={lowStock}>{() => <LowStock />}</Await>
      </Suspense>
    ));

  const html = await render(page);

  expect(markup(html)).toContain("<p>Saffron</p>");
  expect(reads).toEqual(["session=alice-secret"]);
  expect(html).not.toContain("alice-secret");
});

test("a loader read with credentials the page request did not carry stays private", async () => {
  const { api } = productsApi();
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "ssr" })
    .loader(async () => {
      await api.products.get.live({
        ...PRODUCTS_QUERY,
        headers: { authorization: "Bearer service-token" },
      });
      return {};
    })
    .page(() => <LowStock />);

  const html = await render(page);

  expect(markup(html)).toContain("<p>skeleton</p>");
  expect(html).not.toContain("Saffron");
  expect(html).not.toContain("service-token");
});

test("a page header other than the cookie keeps a forwarding read private", async () => {
  const { api } = productsApi();
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "ssr" })
    .loader(async ({ headers }) => {
      await api.products.get.live({
        ...PRODUCTS_QUERY,
        headers: { cookie: headers.cookie, "x-tenant": headers["x-tenant"] },
      });
      return {};
    })
    .page(() => <LowStock />);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/dashboard", route: page }],
    root: layout,
  });

  const html = await (
    await app.handle(
      new Request("http://localhost/dashboard", {
        headers: { cookie: "session=alice-secret", "x-tenant": "acme" },
      })
    )
  ).text();

  expect(markup(html)).toContain("<p>skeleton</p>");
  expect(html).not.toContain("Saffron");
});

/**
 * Loads the server document's body, then mounts a fresh browser router (not a hydration: the
 * streamed Suspense instructions do not run here) with a client on another base (`/api`, as
 * behind a proxy), and reports what it rendered and how many GETs it made.
 */
async function mountInBrowser(
  html: string,
  infinite?: "infinite"
): Promise<{ reads: number; text: string | null }> {
  installDom();
  resetDomState();
  let reads = 0;
  const browserApi = treaty<ReturnType<typeof productsApi>["app"]>("http://localhost:3000/api", {
    fetcher: (() => {
      reads += 1;
      return Promise.resolve(Response.json([{ name: "Refetched" }]));
    }) as unknown as typeof fetch,
  }).use(furinSync);
  function LowStock() {
    const { data } = useQuery(browserApi.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  function LowStockPages() {
    const { pages } = useInfiniteQuery(() => browserApi.products.get.live(PRODUCTS_QUERY), {
      next: () => false,
    });
    return <p>{pages[0]?.[0]?.name ?? "skeleton"}</p>;
  }
  const route: ClientRoute = {
    load: async () => ({
      default: {
        _route: { __type: "FURIN_ROUTE" } as never,
        component: infinite ? LowStockPages : LowStock,
      },
    }),
    pattern: "/dashboard",
    regex: DASHBOARD_PATTERN,
  };
  try {
    document.body.innerHTML = html.match(DOCUMENT_BODY)?.[1] ?? "";
    const rendered = await renderRouter({
      basePath: "",
      initialData: {},
      initialMatch: await loadInitialMatch(route),
      routes: [route],
      syncPath: undefined,
      wrap: undefined,
    });
    const text = rendered.container.textContent;
    rendered.cleanup();
    return { reads, text };
  } finally {
    await uninstallDom();
  }
}

test("the browser adopts the reads the server UI consumed, under its own client base, without a GET", async () => {
  const { api: serverApi } = productsApi();
  function ServerLowStock() {
    const { data } = useQuery(serverApi.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "ssr" })
    .loader(({ headers: { cookie } }) =>
      defer({
        lowStock: (async () => {
          await serverApi.products.get.live({ ...PRODUCTS_QUERY, headers: { cookie } });
        })(),
        unused: (async () => {
          await serverApi.products.get.live({ query: { stock: "out" }, headers: { cookie } });
        })(),
      })
    )
    .page(({ lowStock }) => (
      <Suspense fallback={<p>fallback</p>}>
        <Await resolve={lowStock}>{() => <ServerLowStock />}</Await>
      </Suspense>
    ));
  const html = await render(page);
  expect(html.match(/Saffron/g)).toHaveLength(2);

  expect(await mountInBrowser(html)).toEqual({ reads: 0, text: "Saffron" });
});

test("an ISR page hands its anonymous reads to the browser from the cached HTML", async () => {
  const { api, reads } = productsApi();
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "isr", revalidate: 60 })
    .loader(async () => {
      await api.products.get.live(PRODUCTS_QUERY);
      return {};
    })
    .page(() => <LowStock />);

  const html = await render(page);

  expect(markup(html)).toContain("<p>Saffron</p>");
  expect(reads).toEqual([null]);
  expect(await mountInBrowser(html)).toEqual({ reads: 0, text: "Saffron" });
});

test("a PPR document hands each request its own reads, never in the cached shell", async () => {
  const app = new Elysia().get("/products", ({ request }) => [
    { name: request.headers.get("cookie") === "session=alice-secret" ? "Saffron" : "Cumin" },
  ]);
  const api = treaty(app).use(furinSync);
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "isr", revalidate: 3600 })
    .requestLoader(({ headers }) => ({
      lowStock: (async () => {
        await api.products.get.live({
          ...PRODUCTS_QUERY,
          headers: { cookie: headers.get("cookie") ?? "" },
        });
      })(),
    }))
    .loader(() => ({}))
    .page(({ lowStock }) => (
      <Suspense fallback={<p>fallback</p>}>
        <Await resolve={lowStock}>{() => <LowStock />}</Await>
      </Suspense>
    ));
  const { app: server } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/dashboard", requestKeys: ["lowStock"], route: page }],
    root: layout,
  });
  const visit = async (cookie: string) =>
    (
      await server.handle(new Request("http://localhost/dashboard", { headers: { cookie } }))
    ).text();

  const alice = await visit("session=alice-secret");
  const bob = await visit("session=bob");

  expect(markup(alice)).toContain("<p>Saffron</p>");
  expect(markup(bob)).toContain("<p>Cumin</p>");
  expect(bob).not.toContain("Saffron");
  expect(await mountInBrowser(bob)).toEqual({ reads: 0, text: "Cumin" });
});

test("a cached PPR shell hands off the public reads it rendered", async () => {
  const { api, reads } = productsApi();
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "isr", revalidate: 3600 })
    .requestLoader(() => ({ user: "alice" }))
    .loader(async () => {
      await api.products.get.live(PRODUCTS_QUERY);
      return {};
    })
    .page(() => <LowStock />);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/dashboard", requestKeys: ["user"], route: page }],
    root: layout,
  });
  const visit = async () =>
    (
      await app.handle(
        new Request("http://localhost/dashboard", { headers: { cookie: "session=alice-secret" } })
      )
    ).text();

  await visit();
  const cached = await visit();

  expect(reads).toEqual([null]);
  expect(await mountInBrowser(cached)).toEqual({ reads: 0, text: "Saffron" });
});

test("a PPR resume renders the public reads its cached shell handed off", async () => {
  const { api } = productsApi();
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "isr", revalidate: 3600 })
    .requestLoader(() => ({ user: Promise.resolve("alice") }))
    .loader(async () => {
      await api.products.get.live(PRODUCTS_QUERY);
      return {};
    })
    .page(({ user }) => (
      <>
        <LowStock />
        <Suspense fallback={<p>fallback</p>}>
          <Await resolve={user}>{() => <LowStock />}</Await>
        </Suspense>
      </>
    ));
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/dashboard", requestKeys: ["user"], route: page }],
    root: layout,
  });
  const visit = async () => (await app.handle(new Request("http://localhost/dashboard"))).text();

  await visit();
  const resumed = markup(await visit());

  expect(resumed.match(/Saffron/g)).toHaveLength(2);
  expect(resumed).not.toContain("skeleton");
});

test("a PPR resume keeps the request's own read over the shell's public one", async () => {
  const app = new Elysia().get("/products", ({ request }) => [
    { name: request.headers.get("cookie") === "session=alice-secret" ? "Saffron" : "Cumin" },
  ]);
  const api = treaty(app).use(furinSync);
  function LowStock() {
    const { data } = useQuery(api.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "isr", revalidate: 3600 })
    .requestLoader(({ headers }) => ({
      mine: api.products.get
        .live({ ...PRODUCTS_QUERY, headers: { cookie: headers.get("cookie") ?? undefined } })
        .then(() => "alice"),
    }))
    .loader(async () => {
      await api.products.get.live(PRODUCTS_QUERY);
      return {};
    })
    .page(({ mine }) => (
      <>
        <LowStock />
        <Suspense fallback={<p>fallback</p>}>
          <Await resolve={mine}>{() => <LowStock />}</Await>
        </Suspense>
      </>
    ));
  const { app: server } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/dashboard", requestKeys: ["mine"], route: page }],
    root: layout,
  });
  const visit = async () =>
    (
      await server.handle(
        new Request("http://localhost/dashboard", { headers: { cookie: "session=alice-secret" } })
      )
    ).text();

  await visit();
  const resumed = markup(await visit());

  expect(resumed).toContain('<div hidden id="S:0"><p>Saffron</p></div>');
});

test("a server component reading the same path through another API client does not see the loader's read", async () => {
  const api = treaty(
    new Elysia().get("/products", ({ set }) => {
      set.headers["x-furin-query"] = JSON.stringify({ id: "/products", scope: {}, session: "a" });
      return [{ name: "Saffron" }];
    })
  ).use(furinSync);
  // Another API, on another base, with the same paths: its reads are not the loader's.
  const other =
    treaty<ReturnType<typeof productsApi>["app"]>("http://other.internal").use(furinSync);
  function LowStock() {
    const { data } = useQuery(other.products.get.live(PRODUCTS_QUERY));
    return <p>{data ? data[0]?.name : "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "ssr" })
    .loader(async () => ({ products: (await api.products.get.live(PRODUCTS_QUERY)).data }))
    .page(() => <LowStock />);

  const html = await render(page);

  expect(markup(html)).toContain("<p>skeleton</p>");
});

test("useInfiniteQuery renders and hands off a page the loader read", async () => {
  const { api } = productsApi();
  function LowStockPages() {
    const { pages } = useInfiniteQuery(() => api.products.get.live(PRODUCTS_QUERY), {
      next: () => false,
    });
    return <p>{pages[0]?.[0]?.name ?? "skeleton"}</p>;
  }
  const page = defineRoute("/dashboard")
    .config({ mode: "ssr" })
    .loader(async () => {
      await api.products.get.live(PRODUCTS_QUERY);
      return {};
    })
    .page(() => <LowStockPages />);

  const html = await render(page);

  expect(markup(html)).toContain("<p>Saffron</p>");
  expect(await mountInBrowser(html, "infinite")).toEqual({ reads: 0, text: "Saffron" });
});
