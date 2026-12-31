import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { Link, useRouter } from "../../../src/client/link.tsx";
import { getLocale, useLocale } from "../../../src/client/locale.ts";
import { findOptimisticRuntime } from "../../../src/client/router/optimistic.ts";
import { useSearch } from "../../../src/client/router/search/index.ts";
import type { ClientRoute } from "../../../src/client/router/types.ts";
import { getRouteApi } from "../../../src/client.ts";
import { installDom, resetDomState, uninstallDom } from "../../support/dom.ts";
import { makeNdjsonResponse } from "../../support/navigation-data.ts";
import { dispatchReactEvent, loadInitialMatch, renderRouter } from "../../support/router.ts";

const HOME_RE = /^\/([^/]+)$/;
const MENU_RE = /^\/([^/]+)\/menu$/;
const ITEM_RE = /^\/([^/]+)\/items\/([^/]+)$/;

let originalFetch: typeof fetch;

beforeEach(() => {
  installDom();
  resetDomState();
  // biome-ignore lint/suspicious/noDocumentCookie: the test clears the locale cookie.
  document.cookie = "FURIN_LOCALE=; max-age=0; path=/";
  originalFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.resolve(makeNdjsonResponse({}))) as unknown as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await uninstallDom();
});

/** An app mounted with `furin({ i18n })`, opened on `/fr`. */
async function mountLocalized() {
  let router: ReturnType<typeof useRouter> | undefined;
  const Page = () => {
    router = useRouter();
    return createElement(
      "main",
      null,
      createElement("output", null, `${useLocale()}:${getLocale()}`),
      createElement(Link, { id: "same", to: "/menu" } as never),
      createElement(Link, { id: "switch", locale: "en", to: "/menu" } as never)
    );
  };
  const route = (pattern: string, regex: RegExp): ClientRoute => ({
    load: async () => ({ default: { _route: { layout: null } as never, component: Page } }),
    pattern,
    regex,
  });
  const home = route("/:locale", HOME_RE);
  window.history.replaceState(null, "", "/fr");
  const rendered = await renderRouter({
    basePath: "",
    i18n: true,
    initialData: {},
    initialMatch: await loadInitialMatch(home),
    routes: [home, route("/:locale/menu", MENU_RE)],
    syncPath: undefined,
    wrap: undefined,
  });
  const element = (selector: string) => rendered.container.querySelector(selector) as HTMLElement;
  return { element, rendered, router: () => router as ReturnType<typeof useRouter> };
}

test("links keep the current locale, and <Link locale> switches it and remembers the choice", async () => {
  const { element, rendered } = await mountLocalized();
  try {
    expect(element("output").textContent).toBe("fr:fr");
    expect(element("#same").getAttribute("href")).toBe("/fr/menu");
    expect(element("#switch").getAttribute("href")).toBe("/en/menu");

    await dispatchReactEvent(
      element("#switch"),
      new MouseEvent("click", { bubbles: true, button: 0, cancelable: true })
    );
    await act(() => Promise.resolve());

    expect(window.location.pathname).toBe("/en/menu");
    expect(document.cookie).toContain("FURIN_LOCALE=en");
    expect(element("output").textContent).toBe("en:en");
    expect(element("#same").getAttribute("href")).toBe("/en/menu");
  } finally {
    rendered.cleanup();
  }
});

test("navigate() keeps the current locale unless the target names one", async () => {
  const { rendered, router } = await mountLocalized();
  try {
    await act(() => router().navigate("/menu" as never));
    expect(window.location.pathname).toBe("/fr/menu");

    await act(() => router().navigate({ locale: "en", to: "/" } as never));
    expect(window.location.pathname).toBe("/en");
    expect(document.cookie).toContain("FURIN_LOCALE=en");
  } finally {
    rendered.cleanup();
  }
});

test("navigate() reads the locale of the committed page, not of a pending history entry", async () => {
  const { rendered, router } = await mountLocalized();
  try {
    // Back to an English entry whose page has not committed yet.
    window.history.replaceState(null, "", "/en");
    await act(() => router().navigate("/menu" as never));
    expect(window.location.pathname).toBe("/fr/menu");
  } finally {
    rendered.cleanup();
  }
});

/** The `/items/:id` page of an i18n mount, opened in French. */
async function renderItem(basePath: string, Page: () => ReactElement) {
  const item: ClientRoute = {
    load: async () => ({ default: { _route: { layout: null } as never, component: Page } }),
    pattern: "/:locale/items/:id",
    regex: ITEM_RE,
  };
  window.history.replaceState(null, "", `${basePath}/fr/items/1`);
  return await renderRouter({
    basePath,
    i18n: true,
    initialData: { query: { sort: "name" }, title: "Item" },
    initialMatch: await loadInitialMatch(item),
    routes: [item],
    syncPath: undefined,
    wrap: undefined,
  });
}

test.each([
  ["", "/items/:id"],
  ["/admin", "/admin/items/:id"],
])("mounted at %p, the generated key %s reads and updates the page", async (basePath, key) => {
  const rendered = await renderItem(basePath, () => {
    const [search] = useSearch(key as string);
    const { title } = getRouteApi(key as never).useLoaderData() as { title: string };
    return createElement("main", null, `${title} by ${search.sort}`);
  });
  try {
    expect(rendered.container.textContent).toBe("Item by name");
    await act(() => {
      findOptimisticRuntime(window.location.origin)?.begin((cache) => {
        cache.update(key as string, () => ({ title: "Saved" }) as never);
      });
    });
    expect(rendered.container.textContent).toBe("Saved by name");
  } finally {
    rendered.cleanup();
  }
});

test("useSearch and cache.update take a concrete path without its locale", async () => {
  const rendered = await renderItem("", () => {
    const [search] = useSearch("/items/1" as string);
    const { title } = getRouteApi("/items/:id" as never).useLoaderData() as { title: string };
    return createElement("main", null, `${title} by ${search.sort}`);
  });
  try {
    await act(() => {
      findOptimisticRuntime(window.location.origin)?.begin((cache) => {
        cache.update("/items/1?sort=name" as string, () => ({ title: "Other" }) as never);
        cache.update("/items/1" as string, () => ({ title: "Saved" }) as never);
      });
    });
    expect(rendered.container.textContent).toBe("Saved by name");
  } finally {
    rendered.cleanup();
  }
});
