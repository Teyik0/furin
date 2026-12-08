import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { Link, useRouter } from "../../../src/client/link.tsx";
import { getLocale, useLocale } from "../../../src/client/locale.ts";
import type { ClientRoute } from "../../../src/client/router/index.ts";
import { installDom, resetDomState, uninstallDom } from "../../support/dom.ts";
import { makeNdjsonResponse } from "../../support/navigation-data.ts";
import { dispatchReactEvent, loadInitialMatch, renderRouter } from "../../support/router.ts";

const HOME_RE = /^\/([^/]+)$/;
const MENU_RE = /^\/([^/]+)\/menu$/;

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
