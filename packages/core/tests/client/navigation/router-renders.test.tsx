import { expect, test } from "bun:test";
import { act, createElement, useContext } from "react";
import type { RuntimeData } from "../../../src/client/internal/runtime-types.ts";
import { QueryStoreContext } from "../../../src/client/query.tsx";
import type { QueryStore } from "../../../src/client/query-store.ts";
import type { ClientRoute } from "../../../src/client/router/index.ts";
import { useDomTests } from "../../support/dom.ts";
import { loadInitialMatch, renderRouter } from "../../support/router.ts";

useDomTests();

const HOME_RE = /^\/$/;

async function mountCountingPage(initialData: RuntimeData) {
  const counter = { renders: 0, store: undefined as QueryStore | undefined };
  function Page() {
    counter.renders += 1;
    counter.store = useContext(QueryStoreContext) ?? undefined;
    return createElement("main", null, "page");
  }
  const home: ClientRoute = {
    load: async () => ({ default: { _route: { layout: null } as never, component: Page } }),
    pattern: "/",
    regex: HOME_RE,
  };
  window.history.replaceState(null, "", "/");
  const rendered = await renderRouter({
    basePath: "",
    initialData,
    initialMatch: await loadInitialMatch(home),
    routes: [home],
    syncPath: undefined,
    wrap: undefined,
  });
  return { counter, rendered };
}

test("a query the page does not read never re-renders the route tree", async () => {
  const { counter, rendered } = await mountCountingPage({});
  try {
    const before = counter.renders;
    const url = `${window.location.origin}/api/unrelated`;
    await act(async () => {
      counter.store?.bind(url, () => Promise.resolve({ data: 1, error: null }));
      await counter.store?.fetch(url);
    });
    expect(counter.renders).toBe(before);
  } finally {
    rendered.cleanup();
  }
});

test("seeded query data renders the page once at boot", async () => {
  const { counter, rendered } = await mountCountingPage({
    __furinQueries: [
      {
        data: [1],
        identity: { scope: "posts", session: "s", tags: [] },
        url: `${window.location.origin}/api/posts`,
      },
    ],
  });
  try {
    expect(counter.renders).toBe(1);
  } finally {
    rendered.cleanup();
  }
});
