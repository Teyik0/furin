import { expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { RuntimeData } from "../../../src/client/internal/runtime-types.ts";
import { useRouter } from "../../../src/client/link.tsx";
import { RouterProvider } from "../../../src/client/router/provider.tsx";
import type { LoadedClientRoute } from "../../../src/client/router/types.ts";
import { defineRootRoute, defineRoute } from "../../../src/define-route.ts";
import { adaptDefinedLayout, adaptDefinedPage } from "../../../src/server/router/defined-route.ts";
import { ROUTE_MATCHES_KEY, type SerializedRouteMatch } from "../../../src/shared/route-matches.ts";
import { useDomTests } from "../../support/dom.ts";
import { makeNdjsonResponse, navigationDataPath } from "../../support/navigation-data.ts";

useDomTests();

const TOKEN = "dashboard-token";
/** A plain string: core tests declare no route map to check hrefs against. */
const PAGE_B: string = "/dashboard/b";

/** A payload under root → dashboard layout → page, the dashboard offered for keeping. */
function payload(page: string, dashboard: SerializedRouteMatch, data: RuntimeData): RuntimeData {
  return {
    ...data,
    [ROUTE_MATCHES_KEY]: [
      { fields: {}, status: "success" },
      dashboard,
      { fields: {}, status: "success" },
      { fields: { page: "page" }, status: "success" },
    ],
    page,
    params: {},
    path: `/dashboard/${page}`,
    query: {},
  };
}

const LOADED = { fields: { org: "org" }, keep: { staleTime: 60_000, token: TOKEN } } as const;
const KEPT = { fields: {}, keep: { kept: true, staleTime: 60_000, token: TOKEN } } as const;

/** Mounts `/dashboard/a`; navigation data requests answer with `respond`. */
async function mountDashboard(
  initialDashboard: SerializedRouteMatch,
  respond: (href: string, keep: string | null) => RuntimeData
) {
  let router: ReturnType<typeof useRouter> | undefined;
  const rootLayout = adaptDefinedLayout(
    defineRootRoute()
      .config({ mode: "ssr" })
      .layout(({ children }) => <main>{children}</main>),
    undefined
  );
  const dashboardLayout = adaptDefinedLayout(
    defineRoute("/dashboard")
      .config({ mode: "ssr" })
      .layout(({ children, ...data }) => (
        <section>
          <nav>{String((data as { org?: unknown }).org)}</nav>
          {children}
        </section>
      )),
    rootLayout
  );
  const page = adaptDefinedPage(
    defineRoute("/dashboard/page")
      .config({ mode: "ssr" })
      .page((data) => {
        router = useRouter();
        return (
          <>
            <p>{String((data as { page?: unknown }).page)}</p>
            <output>{String((data as { org?: unknown }).org)}</output>
          </>
        );
      }),
    dashboardLayout
  );
  const routeFor = (name: string): LoadedClientRoute => ({
    component: page.component,
    load: () => Promise.resolve({ default: page }),
    pageRoute: page._route,
    pattern: `/dashboard/${name}`,
    regex: new RegExp(`^/dashboard/${name}$`),
  });
  const requests: { href: string; keep: string | null }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const href = navigationDataPath(input, window.location.origin) ?? String(input);
    const keep = new Headers(init?.headers).get("x-furin-keep");
    requests.push({ href, keep });
    return Promise.resolve(makeNdjsonResponse(respond(href, keep)));
  }) as typeof fetch;
  window.history.replaceState(null, "", "/dashboard/a");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const routes = [routeFor("a"), routeFor("b"), routeFor("c")];
  await act(() =>
    root.render(
      <RouterProvider
        autoRefresh={false}
        basePath=""
        defaultPreload={false}
        defaultPreloadDelay={50}
        defaultPreloadStaleTime={30_000}
        initialData={payload("a", initialDashboard, { org: "acme" })}
        initialDigest={undefined}
        initialMatch={routes[0] ?? null}
        prefetchCacheSize={50}
        root={null}
        routes={routes}
      />
    )
  );
  if (!router) {
    throw new Error("Router did not mount");
  }
  const mounted = router;
  return {
    container,
    requests,
    router: mounted,
    navigate: (href: string) => act(() => mounted.navigate(href)),
    async cleanup() {
      await act(() => root.unmount());
      container.remove();
      globalThis.fetch = originalFetch;
    },
  };
}

/** Answers like the server: keeps the dashboard when asked, else loads `org`. */
function server(org: string, staleTime: number) {
  return (href: string, keep: string | null) =>
    payload(
      href.slice(-1),
      keep === TOKEN
        ? { fields: {}, keep: { kept: true, staleTime, token: TOKEN }, status: "success" }
        : { fields: { org: "org" }, keep: { staleTime, token: TOKEN }, status: "success" },
      keep === TOKEN ? {} : { org }
    );
}

function text(container: HTMLElement): string {
  return `${container.querySelector("nav")?.textContent} ${container.querySelector("p")?.textContent}`;
}

test("a navigation asks to keep a fresh layout and reuses its committed data", async () => {
  const app = await mountDashboard({ ...LOADED, status: "success" }, (href) =>
    payload(href.slice(-1), { ...KEPT, status: "success" }, {})
  );
  try {
    await app.navigate("/dashboard/b");

    expect(app.requests).toEqual([{ href: "/dashboard/b", keep: TOKEN }]);
    expect(text(app.container)).toBe("acme b");

    // The kept data is held again for the next navigation.
    await app.navigate("/dashboard/c");
    expect(app.requests.at(-1)).toEqual({ href: "/dashboard/c", keep: TOKEN });
    expect(text(app.container)).toBe("acme c");
  } finally {
    await app.cleanup();
  }
});

test("a layout the server offers no keep token for reloads on every navigation, as before", async () => {
  const app = await mountDashboard({ fields: { org: "org" }, status: "success" }, (href) =>
    payload(href.slice(-1), { fields: { org: "org" }, status: "success" }, { org: "globex" })
  );
  try {
    await app.navigate("/dashboard/b");
    await app.navigate("/dashboard/c");

    expect(app.requests).toEqual([
      { href: "/dashboard/b", keep: null },
      { href: "/dashboard/c", keep: null },
    ]);
    expect(text(app.container)).toBe("globex c");
  } finally {
    await app.cleanup();
  }
});

test("router.refresh() and any revalidation reload a kept layout", async () => {
  const app = await mountDashboard({ ...LOADED, status: "success" }, server("globex", 60_000));
  try {
    await act(() => app.router.refresh());
    expect(app.requests.at(-1)).toEqual({ href: "/dashboard/a", keep: null });
    expect(text(app.container)).toBe("globex a");

    // What an `X-Furin-Revalidate` header, furinInvalidate() or a Sync path invalidation does.
    app.router.invalidatePrefetch("/elsewhere", "page");
    await app.navigate("/dashboard/b");
    expect(app.requests.at(-1)).toEqual({ href: "/dashboard/b", keep: null });

    await app.navigate("/dashboard/c");
    expect(app.requests.at(-1)).toEqual({ href: "/dashboard/c", keep: TOKEN });
    expect(text(app.container)).toBe("globex c");
  } finally {
    await app.cleanup();
  }
});

test("a layout loaded longer than its staleTime ago reloads", async () => {
  const app = await mountDashboard(
    { fields: { org: "org" }, keep: { staleTime: 20, token: TOKEN }, status: "success" },
    server("globex", 20)
  );
  try {
    await Bun.sleep(30);
    await app.navigate("/dashboard/b");

    expect(app.requests).toEqual([{ href: "/dashboard/b", keep: null }]);
    expect(text(app.container)).toBe("globex b");
  } finally {
    await app.cleanup();
  }
});

test("a prefetch that kept a layout is not committed after the layout's staleTime", async () => {
  const app = await mountDashboard(
    { fields: { org: "org" }, keep: { staleTime: 40, token: TOKEN }, status: "success" },
    server("globex", 40)
  );
  try {
    app.router.prefetch(PAGE_B);
    await act(() => Bun.sleep(0));
    expect(app.requests).toEqual([{ href: "/dashboard/b", keep: TOKEN }]);

    await Bun.sleep(50);
    await app.navigate("/dashboard/b");

    expect(app.requests.at(-1)).toEqual({ href: "/dashboard/b", keep: null });
    expect(text(app.container)).toBe("globex b");
  } finally {
    await app.cleanup();
  }
});

test("a prefetch that kept a layout is not committed after an invalidation", async () => {
  const app = await mountDashboard({ ...LOADED, status: "success" }, server("globex", 60_000));
  try {
    app.router.prefetch(PAGE_B);
    await act(() => Bun.sleep(0));
    app.router.invalidatePrefetch("/elsewhere", "page");

    await app.navigate("/dashboard/b");

    expect(app.requests).toEqual([
      { href: "/dashboard/b", keep: TOKEN },
      { href: "/dashboard/b", keep: null },
    ]);
    expect(text(app.container)).toBe("globex b");
  } finally {
    await app.cleanup();
  }
});

test("a kept field a deeper loader also returns stays the layout's, the page reads its own", async () => {
  const app = await mountDashboard({ ...LOADED, status: "success" }, () => ({
    [ROUTE_MATCHES_KEY]: [
      { fields: {}, status: "success" },
      { ...KEPT, status: "success" },
      { fields: {}, status: "success" },
      { fields: { org: "org", page: "page" }, status: "success" },
    ],
    org: "page-org",
    page: "b",
    params: {},
    path: "/dashboard/b",
    query: {},
  }));
  try {
    await app.navigate("/dashboard/b");

    expect(text(app.container)).toBe("acme b");
    expect(app.container.querySelector("output")?.textContent).toBe("page-org");
  } finally {
    await app.cleanup();
  }
});

test("the title a head() resolves from a kept layout's field is right after the navigation", async () => {
  // The page's head() reads `org`: the server loads the layout it was asked to keep.
  const app = await mountDashboard({ ...LOADED, status: "success" }, (href) => ({
    ...payload(href.slice(-1), { ...LOADED, status: "success" }, { org: "globex" }),
    __furinTitle: `globex · ${href.slice(-1)}`,
  }));
  try {
    await app.navigate("/dashboard/b");

    expect(app.requests).toEqual([{ href: "/dashboard/b", keep: TOKEN }]);
    expect(document.title).toBe("globex · b");
    expect(text(app.container)).toBe("globex b");
  } finally {
    await app.cleanup();
  }
});
