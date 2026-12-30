import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act, createElement, type ReactNode, useState } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { toCrossJSON } from "seroval";
import { type DocumentState, useDocumentState } from "../../../src/client/document.tsx";
import {
  devHydration,
  type HydrateAppOptions,
  hydrateApp,
} from "../../../src/client/hydrate-runtime.ts";
import type { RuntimeData, RuntimeRoute } from "../../../src/client/internal/runtime-types.ts";
import { useRouter } from "../../../src/client/router/context.ts";
import { RouterProvider } from "../../../src/client/router/provider.tsx";
import type { ClientRoute } from "../../../src/client/router/types.ts";
import { buildDeferredScript } from "../../../src/server/render/assemble.ts";
import { buildRouteRegex } from "../../../src/server/router/patterns.ts";
import { ROUTE_MATCHES_KEY } from "../../../src/shared/route-matches.ts";
import { installDom, resetDomState, uninstallDom } from "../../support/dom.ts";
import { makeNdjsonResponse } from "../../support/navigation-data.ts";

const mounted: Root[] = [];
beforeEach(() => {
  installDom();
  resetDomState();
});
// Roots hydrate the whole document: unmount them before the DOM goes away.
afterEach(async () => {
  for (const root of mounted.splice(0)) {
    act(() => root.unmount());
  }
  // The happy-dom window outlives a test: drop the globals hydration keeps on it.
  for (const name of ["__FURIN_DEFERRED__", "__FURIN_HOT_COMPONENTS__", "__FURIN_ROOT__"]) {
    Reflect.deleteProperty(window, name);
  }
  await uninstallDom();
});

function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <main>{children}</main>
      </body>
    </html>
  );
}

/** A client route shaped like the entries of a generated `_hydrate.tsx`. */
function clientRoute(
  pattern: string,
  regex: RegExp,
  component: (props: RuntimeData) => ReactNode
): HydrateAppOptions["routes"] {
  return (root, hotComponent): ClientRoute[] => [
    {
      load: () =>
        Promise.resolve({
          default: {
            _route: { __type: "FURIN_ROUTE", parent: root },
            component: hotComponent(`page:${pattern}`, component),
          },
        }),
      pattern,
      regex,
    },
  ];
}

function options(overrides: Partial<HydrateAppOptions>): HydrateAppOptions {
  return {
    activeHotKeys: [],
    basePath: "",
    i18n: false,
    dev: undefined,
    hydrateRoot,
    log: undefined,
    rootKey: "root:/app/root.tsx",
    rootRoute: { __type: "FURIN_ROUTE", component: Layout } as RuntimeRoute & {
      component: typeof Layout;
    },
    routes: () => [],
    ...overrides,
  };
}

/** A page whose button only counts once React hydrated it. */
function Counter({ title }: RuntimeData) {
  const [count, setCount] = useState(0);
  return (
    <button onClick={() => setCount((value) => value + 1)} type="button">
      {`${String(title)} ${count}`}
    </button>
  );
}

/** Hydrates inside `act`, so React has committed when it resolves to the root, if any. */
function hydrate(overrides: Partial<HydrateAppOptions>): Promise<Root | undefined> {
  return act(async () => {
    const root = await hydrateApp(options(overrides));
    if (root) {
      mounted.push(root);
    }
    return root;
  });
}

function expectInteractive(title: string): void {
  const button = document.querySelector<HTMLButtonElement>("main button");
  act(() => button?.click());
  expect(button?.textContent).toBe(`${title} 1`);
}

/** What the server sends: the rendered page plus its loader payload. */
function serverDocument(bodyHtml: string, data: RuntimeData): void {
  document.documentElement.setAttribute("lang", "en");
  document.head.innerHTML = `<script id="__FURIN_DATA__" type="application/json">${JSON.stringify(data)}</script>`;
  document.body.innerHTML = bodyHtml;
}

test("hydrates the route matching the URL with its embedded loader data", async () => {
  window.history.replaceState(null, "", "/docs/");
  serverDocument('<main><button type="button">Routing 0</button></main>', { title: "Routing" });

  await hydrate({ routes: clientRoute("/docs/*", buildRouteRegex("/docs/*").regex, Counter) });

  expectInteractive("Routing");
});

test.each([
  { basePath: "/furin", pattern: "/docs/*", url: "/furin/docs/" },
  { basePath: "", pattern: "/docs/*", url: "/docs/" },
  // "/furin" only strips on a path boundary.
  { basePath: "/furin", pattern: "/furinity/docs", url: "/furinity/docs/" },
])(
  "hydrates $url against $pattern under base path '$basePath'",
  async ({ basePath, pattern, url }) => {
    window.history.replaceState(null, "", url);
    serverDocument('<main><button type="button">Docs 0</button></main>', { title: "Docs" });

    await hydrate({
      basePath,
      routes: clientRoute(pattern, buildRouteRegex(pattern).regex, Counter),
    });

    expectInteractive("Docs");
  }
);

test("a URL no client route matches stays static and is logged", async () => {
  window.history.replaceState(null, "", "/furin/docs/");
  serverDocument('<main><button type="button">Docs 0</button></main>', { title: "Docs" });
  const errors: string[] = [];

  await hydrate({
    basePath: "",
    log: { error: ({ action }) => errors.push(action), info: () => undefined },
    routes: clientRoute("/docs/*", buildRouteRegex("/docs/*").regex, Counter),
  });

  expect(errors).toEqual(["hydrate_no_match"]);
});

test("a malformed loader payload is logged and reported as a hydration failure", async () => {
  window.history.replaceState(null, "", "/docs/");
  serverDocument('<main><button type="button">Docs 0</button></main>', {});
  document.getElementById("__FURIN_DATA__")?.replaceChildren("{");
  const errors: string[] = [];
  const reported: string[] = [];
  window.addEventListener("furin:client-error", (event) =>
    reported.push((event as CustomEvent<{ phase: string }>).detail.phase)
  );

  await hydrate({
    log: { error: ({ action }) => errors.push(action), info: () => undefined },
    routes: clientRoute("/docs/*", buildRouteRegex("/docs/*").regex, Counter),
  });

  expect(errors).toEqual(["hydrate_failed"]);
  expect(reported).toEqual(["hydrate"]);
});

test("an unknown URL boots the router into its not-found branch", async () => {
  window.history.replaceState(null, "", "/missing");
  // What renderRootNotFound embeds for a root without a loader.
  const data = {
    params: {},
    path: "/missing",
    query: {},
    [ROUTE_MATCHES_KEY]: [
      { fields: {}, status: "success" },
      { error: {}, status: "notFound" },
    ],
  };
  const html = renderToString(
    createElement(RouterProvider, {
      autoRefresh: false,
      basePath: "",
      defaultPreload: "intent",
      defaultPreloadDelay: 50,
      defaultPreloadStaleTime: 30_000,
      initialData: data,
      initialDigest: undefined,
      initialMatch: null,
      prefetchCacheSize: 50,
      root: { __type: "FURIN_ROUTE", layout: Layout },
      routes: [],
    })
  );
  serverDocument(html.slice(html.indexOf("<body>") + 6, html.indexOf("</body>")), data);

  await hydrate({ dev: devHydration });

  expect(document.querySelector("main")?.textContent).toContain("404");
  expect(Reflect.get(window, "__FURIN_ROOT__")).toBeDefined();
});

const MY_404 = () => <h1>MY 404</h1>;
const MY_ERROR = () => <h1>MY ERROR</h1>;

/** A root route that declares `.notFound()` and `.error()`, as the generated entry imports it. */
function rootWithBoundaries(): HydrateAppOptions["rootRoute"] {
  return {
    __type: "FURIN_ROUTE",
    component: Layout,
    errorComponent: MY_ERROR,
    notFoundComponent: MY_404,
  } as HydrateAppOptions["rootRoute"];
}

/** What renderRootNotFound embeds for a root without a loader. */
function unknownUrlData(path: string): RuntimeData {
  return {
    params: {},
    path,
    query: {},
    [ROUTE_MATCHES_KEY]: [
      { fields: {}, status: "success" },
      { error: {}, status: "notFound" },
    ],
  };
}

/** Reports what React could not hydrate, e.g. a mismatch with the server's HTML. */
function strictHydrateRoot(mismatches: unknown[]): typeof hydrateRoot {
  return (container, children, rootOptions) =>
    hydrateRoot(container, children, {
      ...rootOptions,
      onRecoverableError: (error) => mismatches.push(error),
    });
}

test("an unknown URL hydrates the root route's .notFound() the server sent", async () => {
  window.history.replaceState(null, "", "/missing");
  serverDocument("<main><h1>MY 404</h1></main>", unknownUrlData("/missing"));
  const mismatches: unknown[] = [];

  const root = await hydrate({
    hydrateRoot: strictHydrateRoot(mismatches),
    rootRoute: rootWithBoundaries(),
    // No route is loaded, so none has given its boundaries yet.
    routes: clientRoute("/docs/*", buildRouteRegex("/docs/*").regex, Counter),
  });

  // Without a root, the page would only show the HTML the server sent.
  expect(root).toBeDefined();
  expect(document.querySelector("main")?.textContent).toBe("MY 404");
  expect(mismatches).toEqual([]);
});

test("a root loader failure hydrates the root route's .error() the server sent", async () => {
  window.history.replaceState(null, "", "/docs/");
  // A root without its data cannot render: its .error() sits in the minimal document.
  const failed = {
    params: {},
    path: "/docs",
    query: {},
    [ROUTE_MATCHES_KEY]: [
      { error: { digest: "d1", message: "Unavailable", status: 503 }, status: "error" },
    ],
  };
  // <Scripts /> embeds the payload and the head after the screen.
  serverDocument("", {});
  document.head.innerHTML = "";
  document.body.innerHTML = `<h1>MY ERROR</h1><script id="__FURIN_DATA__" type="application/json">${JSON.stringify(failed)}</script><script data-furin-scripts id="__FURIN_HEAD__" type="application/json">{}</script>`;
  const mismatches: unknown[] = [];

  const root = await hydrate({
    hydrateRoot: strictHydrateRoot(mismatches),
    rootRoute: rootWithBoundaries(),
    routes: clientRoute("/docs/*", buildRouteRegex("/docs/*").regex, Counter),
  });

  // Without a root, the page would only show the HTML the server sent.
  expect(root).toBeDefined();
  expect(document.querySelector("h1")?.textContent).toBe("MY ERROR");
  expect(mismatches).toEqual([]);
});

test("a client navigation to an unknown URL renders the root route's .notFound()", async () => {
  window.history.replaceState(null, "", "/docs/");
  serverDocument('<main><button type="button">Docs 0</button></main>', { title: "Docs" });
  const rootRoute = rootWithBoundaries();
  const [route] = clientRoute(
    "/docs/*",
    buildRouteRegex("/docs/*").regex,
    Counter
  )(rootRoute, (_key, component) => component);
  if (!route) {
    throw new Error("Missing test route");
  }
  let navigate: ReturnType<typeof useRouter>["navigate"] | undefined;
  await hydrate({
    rootRoute,
    // The page's own group shares the root's depth and declares its own .notFound().
    routes: (root) => [
      {
        ...route,
        load: async () => ({
          default: {
            _route: { __type: "FURIN_ROUTE", parent: root },
            component(props: RuntimeData) {
              ({ navigate } = useRouter());
              return Counter(props);
            },
          },
          segmentBoundaries: [
            { depth: 0, notFound: MY_404 },
            { depth: 0, isRoot: false, notFound: () => <h1>GROUP 404</h1> },
          ],
        }),
      },
    ],
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() =>
    Promise.resolve(
      new Response(
        `<html><head><script id="__FURIN_DATA__" type="application/json">${JSON.stringify(unknownUrlData("/missing"))}</script></head></html>`,
        { status: 404 }
      )
    )) as unknown as typeof fetch);

  await act(() => navigate?.({ to: "/missing" as string }));
  fetchSpy.mockRestore();

  expect(document.querySelector("main")?.textContent).toBe("MY 404");
});

test("deferred loader fields settle whether their chunk streamed before or after hydration", async () => {
  window.history.replaceState(null, "", "/docs/");
  serverDocument('<main><button type="button">Docs 0</button></main>', { title: "Docs" });
  // The registry script the server streams ahead of the page.
  const script = buildDeferredScript(["early", "late"], undefined);
  new Function("window", script.slice(script.indexOf(">") + 1, script.lastIndexOf("</script>")))(
    window
  );
  const registry = Reflect.get(window, "__FURIN_DEFERRED__");
  registry.resolve("early", toCrossJSON("ready"));
  const received: RuntimeData[] = [];

  await hydrate({
    routes: clientRoute("/docs/*", buildRouteRegex("/docs/*").regex, (props) => {
      received.push(props);
      return Counter(props);
    }),
  });
  await act(async () => registry.resolve("late", toCrossJSON("streamed")));

  expect(await received[0]?.early).toBe("ready");
  expect(await received[0]?.late).toBe("streamed");
});

test("a development re-evaluation re-renders the existing root and keeps page state", async () => {
  window.history.replaceState(null, "", "/docs/");
  serverDocument('<main><button type="button">Docs 0</button></main>', { title: "Docs" });
  const routes = clientRoute("/docs/*", buildRouteRegex("/docs/*").regex, Counter);
  await hydrate({ activeHotKeys: ["page:/docs/*"], dev: devHydration, routes });
  expectInteractive("Docs");
  const root = Reflect.get(window, "__FURIN_ROOT__");

  // Bun re-evaluates the generated entry after a hot update; the router
  // refetches the page's loader data before it commits.
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() =>
    Promise.resolve(makeNdjsonResponse({ title: "Fresh" }))) as unknown as typeof fetch);
  await hydrate({ activeHotKeys: ["page:/docs/*"], dev: devHydration, routes });
  fetchSpy.mockRestore();

  expect(Reflect.get(window, "__FURIN_ROOT__")).toBe(root);
  expect(document.querySelector("main button")?.textContent).toBe("Fresh 1");
});

test("an unmatched URL in development is reported to the error overlay", async () => {
  window.history.replaceState(null, "", "/missing");
  serverDocument("<main></main>", {});
  const reported: unknown[] = [];
  window.addEventListener("furin:client-error", (event) =>
    reported.push((event as CustomEvent<{ error: Error; phase: string }>).detail)
  );
  const consoleError = spyOn(console, "error").mockImplementation(() => undefined);

  await hydrate({ dev: devHydration });

  consoleError.mockRestore();
  expect(reported).toEqual([
    {
      error: new Error("[furin] No client route matches /missing; the page stays static."),
      phase: "hydrate",
    },
  ]);
});

test("a hot component update swaps the page in place without refetching its data", async () => {
  window.history.replaceState(null, "", "/docs/");
  serverDocument('<main><button type="button">Docs 0</button></main>', { title: "Docs" });
  await hydrate({
    activeHotKeys: ["page:/docs/*"],
    dev: devHydration,
    routes: clientRoute("/docs/*", buildRouteRegex("/docs/*").regex, Counter),
  });
  expectInteractive("Docs");
  const fetchSpy = spyOn(globalThis, "fetch");

  await act(() =>
    Reflect.get(window, "__FURIN_HMR_UPDATE__")(
      "/docs/*",
      ({ title }: RuntimeData) => <p>{`Edited ${String(title)}`}</p>,
      false
    )
  );

  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
  expect(document.querySelector("main")?.textContent).toBe("Edited Docs");
});

test("restores the document state the server rendered", async () => {
  window.history.replaceState(null, "", "/docs/");
  serverDocument('<main><button type="button">Docs 0</button></main>', { title: "Docs" });
  document.head.insertAdjacentHTML(
    "beforeend",
    '<meta name="furin-build-id" content="b1"><link rel="icon" href="/icon.svg"><script type="module" src="/other.js"></script><script data-furin-entry src="/_client/entry.js"></script>'
  );
  const states: Array<DocumentState | null> = [];

  await hydrate({
    routes: clientRoute("/docs/*", buildRouteRegex("/docs/*").regex, (props) => {
      states.push(useDocumentState());
      return Counter(props);
    }),
  });

  expect(states[0]?.assets).toMatchObject({
    buildId: "b1",
    entryModule: "/_client/entry.js",
    faviconHref: "/icon.svg",
  });
  expect(states[0]?.dataJson).toBe('{"title":"Docs"}');
});
