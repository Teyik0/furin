import { afterEach, beforeEach, expect, test } from "bun:test";
import { createElement } from "react";
import { Link } from "../../../src/client/link.tsx";
import type { ClientRoute } from "../../../src/client/router/index.ts";
import { installDom, resetDomState, uninstallDom, waitForDom } from "../../support/dom.ts";
import { makeNdjsonResponse, navigationDataPath } from "../../support/navigation-data.ts";
import { dispatchReactEvent, flushReactUpdates, renderRouterAt } from "../../support/router.ts";

const PAGE_A_RE = /^\/page-a$/;
const PAGE_B_RE = /^\/page-b$/;

let originalFetch: typeof fetch;

beforeEach(() => {
  installDom();
  resetDomState();
  originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) =>
    Promise.resolve(
      navigationDataPath(input, window.location.origin) === "/page-b"
        ? makeNdjsonResponse({ __furinTitle: "Page B" })
        : new Response(null, { status: 404 })
    )) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await uninstallDom();
});

function route(pattern: string, regex: RegExp, content: string): ClientRoute {
  const Page = () =>
    createElement("main", null, content, createElement(Link, { to: "/page-b" }, "Go"));
  return {
    load: async () => ({ default: { _route: { layout: null } as never, component: Page } }),
    pattern,
    regex,
  };
}

test("a client navigation announces the new page title to screen readers", async () => {
  document.title = "Page A";
  const { cleanup, container } = await renderRouterAt(
    [route("/page-a", PAGE_A_RE, "Page A"), route("/page-b", PAGE_B_RE, "Page B")],
    "/page-a",
    undefined
  );
  try {
    const announcer = () => document.querySelector('[aria-live="assertive"]');
    expect(announcer()?.textContent ?? "").toBe("");
    const link = container.querySelector('a[href="/page-b"]') as HTMLAnchorElement;
    await dispatchReactEvent(link, new MouseEvent("click", { bubbles: true, cancelable: true }));
    await waitForDom(() => window.location.pathname === "/page-b", undefined);
    await flushReactUpdates();
    expect(announcer()?.textContent).toBe("Page B");
  } finally {
    cleanup();
  }
});
