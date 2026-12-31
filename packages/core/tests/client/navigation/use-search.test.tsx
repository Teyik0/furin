import { describe, expect, mock, test } from "bun:test";
import { act, createElement, memo, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { RouterContext, type RouterContextValue } from "../../../src/client/link.tsx";
import { useNavigate } from "../../../src/client/router/navigation.ts";
import { useSearch } from "../../../src/client/router/search/index.ts";
import {
  createSearchStore,
  type SearchStore,
  SearchStoreContext,
  searchSnapshotFromRouterContext,
} from "../../../src/client/router/search-store.ts";
import { useDomTests } from "../../support/dom.ts";
import { makeRouterContext as makeBaseRouterContext } from "../../support/router.ts";

const PRODUCTS_RE = /^\/products$/;

function makeRouterContext(overrides: Partial<RouterContextValue> | undefined): RouterContextValue {
  return makeBaseRouterContext({
    currentPattern: new URL(overrides?.currentHref ?? "/", "http://furin.local").pathname,
    ...(overrides ?? {}),
  });
}

async function renderWithRouter(
  element: React.ReactElement,
  ctx: RouterContextValue
): Promise<{
  cleanup: () => Promise<void>;
  container: HTMLDivElement;
  root: Root;
  searchStore: SearchStore;
}> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const searchStore = createSearchStore(searchSnapshotFromRouterContext(ctx));

  await act(() => {
    root.render(
      createElement(
        SearchStoreContext.Provider,
        { value: searchStore },
        createElement(RouterContext.Provider, { value: ctx }, element)
      )
    );
  });

  return {
    cleanup: async () => {
      await act(() => {
        root.unmount();
      });
      container.remove();
    },
    container,
    root,
    searchStore,
  };
}

describe("useSearch", () => {
  useDomTests();

  test("object selections remain stable while search changes are delivered", async () => {
    function Page() {
      const [search] = useSearch("/products", (value) => ({ page: value.page }));
      return createElement("output", null, String(search.page));
    }
    const context = makeRouterContext({ currentHref: "/products?page=1", search: { page: 1 } });
    const view = await renderWithRouter(createElement(Page), context);
    try {
      expect(view.container.textContent).toBe("1");
      await act(() => {
        view.searchStore.setSnapshot({
          ...searchSnapshotFromRouterContext(context),
          search: { page: 2 },
        });
        view.searchStore.flush();
      });
      expect(view.container.textContent).toBe("2");
    } finally {
      await view.cleanup();
    }
  });

  test("keeps the matching root fallback usable without a router provider", () => {
    function Page() {
      const [search] = useSearch("/");
      return createElement("output", null, JSON.stringify(search));
    }

    expect(renderToStaticMarkup(createElement(Page))).toBe("<output>{}</output>");
  });

  test("rejects a route hint that does not match the rendered route", () => {
    function Page(): React.ReactElement {
      const [search] = useSearch("/products");
      return createElement("output", null, String(search.page));
    }

    const context = makeRouterContext({ currentHref: "/settings?page=2", search: { page: 2 } });
    const store = createSearchStore(searchSnapshotFromRouterContext(context));

    expect(() =>
      renderToStaticMarkup(
        createElement(SearchStoreContext.Provider, { value: store }, createElement(Page))
      )
    ).toThrow('useSearch("/products")');
  });

  test("rejects a route hint when no route is matched", () => {
    function Page(): React.ReactElement {
      const [search] = useSearch("/products");
      return createElement("output", null, String(search.page));
    }

    const context = makeRouterContext({
      currentHref: "/products",
      currentPattern: undefined,
      search: { page: 2 },
    });
    const store = createSearchStore(searchSnapshotFromRouterContext(context));

    expect(() =>
      renderToStaticMarkup(
        createElement(SearchStoreContext.Provider, { value: store }, createElement(Page))
      )
    ).toThrow('useSearch("/products")');
  });

  test("reads search for a named dynamic route", () => {
    function Page(): React.ReactElement {
      const [search] = useSearch("/products/:productId" as string);
      return createElement("output", null, String(search.page));
    }

    const context = makeRouterContext({
      currentHref: "/products/42?page=2",
      currentPattern: "/products/:productId",
      search: { page: 2 },
    });
    const store = createSearchStore(searchSnapshotFromRouterContext(context));

    expect(
      renderToStaticMarkup(
        createElement(SearchStoreContext.Provider, { value: store }, createElement(Page))
      )
    ).toBe("<output>2</output>");
  });

  test("reads the current server-resolved search from router context", async () => {
    function Page(): React.ReactElement {
      const [search] = useSearch("/products");
      return createElement("output", null, String(search.page));
    }

    const rendered = await renderWithRouter(
      createElement(Page),
      makeRouterContext({ currentHref: "/products?page=2", search: { page: 2 } })
    );

    expect(rendered.container.textContent).toBe("2");
    await rendered.cleanup();
  });

  test("returns an empty object for routes without search", async () => {
    function Page(): React.ReactElement {
      const [search] = useSearch("/");
      return createElement("output", null, JSON.stringify(search));
    }

    const rendered = await renderWithRouter(createElement(Page), makeRouterContext({ search: {} }));

    expect(rendered.container.textContent).toBe("{}");
    await rendered.cleanup();
  });

  test("selector subscribers do not rerender when the selected value is unchanged", async () => {
    let renders = 0;

    const PageSelector = memo(function PageSelectorComponent(): React.ReactElement {
      renders += 1;
      const [page] = useSearch("/products", (search) => search.page);
      return createElement("output", null, String(page));
    });

    const rendered = await renderWithRouter(
      createElement(PageSelector),
      makeRouterContext({
        currentHref: "/products?page=1&q=react",
        search: { page: 1, q: "react" },
      })
    );

    expect(rendered.container.textContent).toBe("1");
    expect(renders).toBe(1);

    await act(() => {
      rendered.searchStore.setSnapshot({
        basePath: "",
        currentHref: "/products?page=1&q=bun",
        currentPattern: "/products",
        navigate: () => Promise.resolve(),
        search: { page: 1, q: "bun" },
        searchRoutes: [],
      });
      rendered.searchStore.flush();
    });

    expect(rendered.container.textContent).toBe("1");
    expect(renders).toBe(1);

    await act(() => {
      rendered.searchStore.setSnapshot({
        basePath: "",
        currentHref: "/products?page=2&q=bun",
        currentPattern: "/products",
        navigate: () => Promise.resolve(),
        search: { page: 2, q: "bun" },
        searchRoutes: [],
      });
      rendered.searchStore.flush();
    });

    expect(rendered.container.textContent).toBe("2");
    expect(renders).toBe(2);
    await rendered.cleanup();
  });
});

describe("useNavigate", () => {
  useDomTests();

  test("interpolates path params before navigation", async () => {
    const navigate = mock<RouterContextValue["navigate"]>(() => Promise.resolve());

    function Page(): React.ReactElement {
      const go = useNavigate();
      useEffect(() => {
        go({ params: { boardId: 42 }, search: { page: 2 }, to: "/elysia-boards/:boardId" });
      }, [go]);
      return createElement("output");
    }

    const rendered = await renderWithRouter(createElement(Page), makeRouterContext({ navigate }));

    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(navigate).toHaveBeenCalledWith("/elysia-boards/42?page=2", {
        replace: undefined,
        resetScroll: undefined,
        search: { page: 2 },
        shallow: undefined,
      });
    } finally {
      await rendered.cleanup();
    }
  });

  test("navigates with typed search and omits default-equivalent values", async () => {
    const navigate = mock<RouterContextValue["navigate"]>(() => Promise.resolve());

    function Page(): React.ReactElement {
      const go = useNavigate();
      useEffect(() => {
        go({ search: { page: 1 }, to: "/products" });
      }, [go]);
      return createElement("output");
    }

    const rendered = await renderWithRouter(
      createElement(Page),
      makeRouterContext({
        navigate,
        searchRoutes: [
          {
            pattern: "/products",
            regex: PRODUCTS_RE,
            searchDefaults: { page: 1 },
          },
        ],
      })
    );

    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(navigate).toHaveBeenCalledWith("/products", {
        replace: undefined,
        resetScroll: undefined,
        search: { page: 1 },
        shallow: undefined,
      });
    } finally {
      await rendered.cleanup();
    }
  });

  test("passes replace and resetScroll options to router navigation", async () => {
    const navigate = mock<RouterContextValue["navigate"]>(() => Promise.resolve());

    function Page(): React.ReactElement {
      const go = useNavigate();
      useEffect(() => {
        go({ replace: true, resetScroll: false, search: { page: 2 }, to: "/products" });
      }, [go]);
      return createElement("output");
    }

    const rendered = await renderWithRouter(createElement(Page), makeRouterContext({ navigate }));

    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(navigate).toHaveBeenCalledWith("/products?page=2", {
        replace: true,
        resetScroll: false,
        search: { page: 2 },
        shallow: undefined,
      });
    } finally {
      await rendered.cleanup();
    }
  });
});

describe("useSearch setter", () => {
  useDomTests();

  test("rejects a stale setter after navigating to another route", async () => {
    const navigate = mock<RouterContextValue["navigate"]>(() => Promise.resolve());
    let setPage!: (page: number) => Promise<void>;

    function Page(): React.ReactElement {
      const [, setSearch] = useSearch("/products");
      setPage = (page) => setSearch({ page });
      return createElement("output");
    }

    const rendered = await renderWithRouter(
      createElement(Page),
      makeRouterContext({ currentHref: "/products?page=1", navigate, search: { page: 1 } })
    );

    try {
      rendered.searchStore.setSnapshot({
        basePath: "",
        currentHref: "/settings",
        currentPattern: "/settings",
        navigate,
        search: {},
        searchRoutes: [],
      });
      await expect(setPage(2)).rejects.toThrow('useSearch("/products")');
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      await rendered.cleanup();
    }
  });

  test("updates search by navigating from the current logical pathname", async () => {
    const navigate = mock<RouterContextValue["navigate"]>(() => Promise.resolve());

    function Page(): React.ReactElement {
      const [, setSearch] = useSearch("/products");
      useEffect(() => {
        setSearch({ page: 2 });
      }, [setSearch]);
      return createElement("output");
    }

    const rendered = await renderWithRouter(
      createElement(Page),
      makeRouterContext({
        currentHref: "/products?page=1",
        navigate,
        search: { page: 1 },
      })
    );

    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(navigate).toHaveBeenCalledWith("/products?page=2", { search: { page: 2 } });
    } finally {
      await rendered.cleanup();
    }
  });

  test("can replace the current history entry", async () => {
    const navigate = mock<RouterContextValue["navigate"]>(() => Promise.resolve());

    function Page(): React.ReactElement {
      const [, setSearch] = useSearch("/products");
      useEffect(() => {
        setSearch({ page: 2 }, { replace: true, resetScroll: false });
      }, [setSearch]);
      return createElement("output");
    }

    const rendered = await renderWithRouter(
      createElement(Page),
      makeRouterContext({
        currentHref: "/products?page=1",
        navigate,
        search: { page: 1 },
      })
    );

    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(navigate).toHaveBeenCalledWith("/products?page=2", {
        replace: true,
        resetScroll: false,
        search: { page: 2 },
      });
    } finally {
      await rendered.cleanup();
    }
  });

  test("merges functional updates with the current search", async () => {
    const navigate = mock<RouterContextValue["navigate"]>(() => Promise.resolve());

    function Page(): React.ReactElement {
      const [, setSearch] = useSearch("/products");
      useEffect(() => {
        setSearch((prev) => ({ page: Number(prev.page) + 1 }));
      }, [setSearch]);
      return createElement("output");
    }

    const rendered = await renderWithRouter(
      createElement(Page),
      makeRouterContext({
        currentHref: "/products?page=1&tag=react",
        navigate,
        search: { page: 1, tag: "react" },
      })
    );

    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(navigate).toHaveBeenCalledWith("/products?page=2&tag=react", {
        search: { page: 2, tag: "react" },
      });
    } finally {
      await rendered.cleanup();
    }
  });

  test("shows the requested search at once while its navigation loads", async () => {
    const pending = Promise.withResolvers<void>();
    const navigate = mock<RouterContextValue["navigate"]>(() => pending.promise);
    let setSearch!: ReturnType<typeof useSearch<"/products">>[1];

    function Page(): React.ReactElement {
      const [search, set] = useSearch("/products");
      setSearch = set;
      return createElement("output", null, String(search.page));
    }

    const rendered = await renderWithRouter(
      createElement(Page),
      makeRouterContext({ currentHref: "/products?page=1", navigate, search: { page: 1 } })
    );

    try {
      const navigations: Promise<void>[] = [];
      await act(() => {
        navigations.push(setSearch((prev) => ({ page: Number(prev.page) + 1 })));
        navigations.push(setSearch((prev) => ({ page: Number(prev.page) + 1 })));
      });
      expect(rendered.container.textContent).toBe("3");
      expect(navigate).toHaveBeenLastCalledWith("/products?page=3", { search: { page: 3 } });
      await act(async () => {
        pending.reject(new Error("offline"));
        await Promise.allSettled(navigations);
      });
      expect(rendered.container.textContent).toBe("1");
    } finally {
      await rendered.cleanup();
    }
  });

  test("omits default-equivalent values from the navigated URL", async () => {
    const navigate = mock<RouterContextValue["navigate"]>(() => Promise.resolve());

    function Page(): React.ReactElement {
      const [, setSearch] = useSearch("/products");
      useEffect(() => {
        setSearch({ page: 1 });
      }, [setSearch]);
      return createElement("output");
    }

    const rendered = await renderWithRouter(
      createElement(Page),
      makeRouterContext({
        currentHref: "/products?page=2",
        navigate,
        search: { page: 2 },
        searchRoutes: [
          {
            pattern: "/products",
            regex: PRODUCTS_RE,
            searchDefaults: { page: 1 },
          },
        ],
      } as Partial<RouterContextValue>)
    );

    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(navigate).toHaveBeenCalledWith("/products", { search: { page: 1 } });
    } finally {
      await rendered.cleanup();
    }
  });
});
