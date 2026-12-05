import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { useRouter } from "../../../src/client/link.tsx";
import type { ClientRoute } from "../../../src/client/router/index.ts";
import { installDom, resetDomState, uninstallDom } from "../../support/dom.ts";
import { makeNdjsonResponse } from "../../support/navigation-data.ts";
import { loadInitialMatch, renderRouter } from "../../support/router.ts";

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
