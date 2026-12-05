import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { AnyElysia } from "elysia";
import { createElement } from "react";
import { DocumentProvider, HeadContent } from "../../../src/client/document.tsx";
import { Link } from "../../../src/client/link.tsx";
import type { ClientRoute } from "../../../src/client/router/index.ts";
import type { HeadOptions } from "../../../src/client.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { parseDeferredNdjson } from "../../../src/shared/deferred-ndjson.ts";
import { installDom, resetDomState, uninstallDom, waitForDom } from "../../support/dom.ts";
import { navigationDataPath } from "../../support/navigation-data.ts";
import { mountProductionPages } from "../../support/production-app.ts";
import { dispatchReactEvent, flushReactUpdates, renderRouterAt } from "../../support/router.ts";

const DOCS_RE = /^\/docs$/;
const PLAIN_RE = /^\/docs\/plain$/;

const originalDevMode = IS_DEV;
let app: AnyElysia;
let originalFetch: typeof fetch;

beforeAll(async () => {
  __setDevMode(false);
  ({ app } = await mountProductionPages(
    {
      pagesDir: join(import.meta.dir, "../../fixtures/pages/route-heads"),
      prefix: "",
      style: "tanstack",
    },
    ""
  ));
});

afterAll(() => {
  __resetCompileContext();
  __clearInstanceRegistry();
  __setDevMode(originalDevMode);
});

/** The fixture app answers the router's navigation data requests. */
function serverData(path: string): Promise<Response> {
  return app.handle(new Request(`http://localhost${path}?_furin=data`));
}

beforeEach(() => {
  installDom();
  resetDomState();
  originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const path = navigationDataPath(input, window.location.origin);
    return path === null ? Promise.resolve(new Response(null, { status: 404 })) : serverData(path);
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await uninstallDom();
});

function route(pattern: string, regex: RegExp): ClientRoute {
  const Page = () =>
    createElement(
      "main",
      null,
      createElement(HeadContent),
      createElement(Link, { to: "/docs/plain" }, "Plain")
    );
  return {
    load: async () => ({ default: { _route: { layout: null } as never, component: Page } }),
    pattern,
    regex,
  };
}

function metaContent(selector: string): (string | null)[] {
  return [...document.querySelectorAll(selector)].map((meta) => meta.getAttribute("content"));
}

test("a client navigation swaps the merged head and keeps the inherited tags", async () => {
  const response = await serverData("/docs");
  if (response.body === null) {
    throw new Error("Expected navigation data for /docs.");
  }
  const { syncData } = await parseDeferredNdjson(response.body, undefined);
  document.title = String(syncData.__furinTitle);
  const { cleanup, container } = await renderRouterAt(
    [route("/docs", DOCS_RE), route("/docs/plain", PLAIN_RE)],
    "/docs",
    (router) =>
      createElement(DocumentProvider, {
        // biome-ignore lint/correctness/noChildrenProp: DocumentProvider wraps the router.
        children: router,
        value: {
          assets: {
            buildId: undefined,
            entryModule: undefined,
            faviconHref: undefined,
            frameworkModules: [],
            staticMode: false,
            stylesheets: [],
          },
          dataJson: undefined,
          head: syncData.__furinHead as HeadOptions,
          syncJson: undefined,
        },
      })
  );
  try {
    expect(document.title).toBe("Introduction | Docs | Furin");
    expect(metaContent('meta[name="description"]')).toEqual(["Learn Furin"]);
    expect(metaContent('meta[property="og:site_name"]')).toEqual(["Furin"]);

    const link = container.querySelector('a[href="/docs/plain"]') as HTMLAnchorElement;
    await dispatchReactEvent(link, new MouseEvent("click", { bubbles: true, cancelable: true }));
    await waitForDom(() => window.location.pathname === "/docs/plain", undefined);
    await flushReactUpdates();

    expect(document.title).toBe("Docs | Furin");
    expect(metaContent('meta[name="description"]')).toEqual(["Site default"]);
    expect(metaContent('meta[property="og:site_name"]')).toEqual(["Furin"]);
    expect(metaContent('meta[name="robots"]')).toEqual(["noindex"]);
  } finally {
    cleanup();
  }
});
