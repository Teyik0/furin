import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RouterContext, useRouter } from "../../../src/client/link.tsx";
import { withRouteSnapshot } from "../../../src/client/route-api.tsx";
import { findOptimisticRuntime } from "../../../src/client/router/optimistic.ts";
import { useSearch } from "../../../src/client/router/search/index.ts";
import type { ClientRoute } from "../../../src/client/router/types.ts";
import { getRouteApi } from "../../../src/client.ts";
import { installDom, resetDomState, uninstallDom } from "../../support/dom.ts";
import { makeNdjsonResponse } from "../../support/navigation-data.ts";
import { loadInitialMatch, makeRouterContext, renderRouter } from "../../support/router.ts";

const HOME_RE = /^\/$/;
const MENU_RE = /^\/menu$/;

let originalFetch: typeof fetch;
let requested: string[] = [];

beforeEach(() => {
  installDom();
  resetDomState();
  originalFetch = globalThis.fetch;
  requested = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = new URL(String(input), window.location.origin);
    requested.push(url.pathname);
    return Promise.resolve(makeNdjsonResponse({}));
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await uninstallDom();
});

/** An app mounted with `furin({ prefix: "/admin" })`. */
async function mountAdmin() {
  let router: ReturnType<typeof useRouter> | undefined;
  const Page = () => {
    router = useRouter();
    return createElement("main", null, "page");
  };
  const route = (pattern: string, regex: RegExp): ClientRoute => ({
    load: async () => ({ default: { _route: { layout: null } as never, component: Page } }),
    pattern,
    regex,
  });
  const home = route("/", HOME_RE);
  window.history.replaceState(null, "", "/admin");
  const rendered = await renderRouter({
    basePath: "/admin",
    initialData: {},
    initialMatch: await loadInitialMatch(home),
    routes: [home, route("/menu", MENU_RE)],
    syncPath: undefined,
    wrap: undefined,
  });
  return { rendered, router: () => router as ReturnType<typeof useRouter> };
}

test("navigate and prefetch take paths spelled with the mount prefix", async () => {
  const { rendered, router } = await mountAdmin();
  try {
    await act(async () => {
      router().prefetch("/admin/menu" as never);
      await router().navigate({ to: "/admin/menu" } as never);
    });
    expect(window.location.pathname).toBe("/admin/menu");
    await act(() => router().navigate("/menu" as never));
    expect(window.location.pathname).toBe("/admin/menu");
    expect(requested.filter((path) => path.includes("/admin/admin"))).toEqual([]);
  } finally {
    rendered.cleanup();
  }
});

/** The `/admin` mount, opened on `/admin/menu`, whose page renders `Page`. */
async function renderMenu(Page: () => ReactElement) {
  const menu: ClientRoute = {
    load: async () => ({ default: { _route: { layout: null } as never, component: Page } }),
    pattern: "/menu",
    regex: MENU_RE,
  };
  window.history.replaceState(null, "", "/admin/menu");
  return await renderRouter({
    basePath: "/admin",
    initialData: { query: { sort: "name" }, title: "Menu" },
    initialMatch: await loadInitialMatch(menu),
    routes: [menu],
    syncPath: undefined,
    wrap: undefined,
  });
}

test.each(["/admin/menu", "/menu"])(
  "useSearch and getRouteApi read the page as %s",
  async (key) => {
    const api = getRouteApi(key as never);
    const rendered = await renderMenu(() => {
      const [search] = useSearch(key as string);
      const { title } = api.useLoaderData() as { title: string };
      return createElement("main", null, `${title} by ${search.sort}`);
    });
    try {
      expect(rendered.container.textContent).toBe("Menu by name");
    } finally {
      rendered.cleanup();
    }
  }
);

test("getRouteApi reads a prefixed key during SSR", () => {
  const Page = () =>
    createElement(
      "main",
      null,
      (getRouteApi("/admin/menu" as never).useLoaderData() as { title: string }).title
    );
  const page = withRouteSnapshot(createElement(Page), "/menu", { title: "Menu" });

  expect(
    renderToStaticMarkup(
      createElement(
        RouterContext.Provider,
        { value: makeRouterContext({ basePath: "/admin", currentHref: "/menu" }) },
        page
      )
    )
  ).toBe("<main>Menu</main>");
});

test.each(["/admin/menu", "/menu"])(
  "an optimistic update targets the page as %s",
  async (target) => {
    const rendered = await renderMenu(() => {
      const { title } = getRouteApi("/menu" as never).useLoaderData() as { title: string };
      return createElement("main", null, title);
    });
    try {
      await act(() => {
        findOptimisticRuntime(window.location.origin)?.begin((cache) => {
          cache.update(target as string, () => ({ title: "Saved" }) as never);
        });
      });
      expect(rendered.container.textContent).toBe("Saved");
    } finally {
      rendered.cleanup();
    }
  }
);
