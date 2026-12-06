import { afterEach, beforeEach, expect, test } from "bun:test";
import { Suspense } from "react";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { Await } from "../../../src/shared/await.tsx";
import { defer } from "../../../src/shared/defer.ts";
import { mountProductionApp } from "../../support/production-app.ts";

const DOCUMENT_END = "</body></html>";
/** Bun declares HTMLRewriter as a global class, not as a `globalThis` property. */
const globals = globalThis as unknown as { HTMLRewriter: unknown };
const rewriter = globals.HTMLRewriter;
let previousDevMode: boolean;
beforeEach(() => {
  previousDevMode = IS_DEV;
  __setDevMode(false);
});
afterEach(() => {
  globals.HTMLRewriter = rewriter;
  __resetCompileContext();
  __setDevMode(previousDevMode);
});

test("SSR streams React's bytes and moves the document end without an HTML rewrite pass", async () => {
  globals.HTMLRewriter = class {
    constructor() {
      throw new Error("SSR must not parse the document again");
    }
  };
  const root = defineRootRoute()
    .config({ mode: "ssr" })
    .loader(() =>
      defer({
        greeting: new Promise<string>((resolve) => setTimeout(() => resolve("héllo 🎉"), 5)),
      })
    )
    .layout(({ children, greeting }) => (
      <html lang="en">
        <head>
          <HeadContent />
        </head>
        <body>
          <Suspense fallback={<p>Loading</p>}>
            <Await resolve={greeting}>{(value) => <h1>{value}</h1>}</Await>
          </Suspense>
          {children}
          <Scripts />
        </body>
      </html>
    ));
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .page(() => <p>wörld</p>);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/", route: page }],
    root,
  });

  const html = await (await app.handle(new Request("http://localhost/"))).text();

  expect(html.endsWith(DOCUMENT_END)).toBe(true);
  expect(html.split(DOCUMENT_END)).toHaveLength(2);
  expect(html).toContain("<p>wörld</p>");
  expect(html).toContain("héllo 🎉");
});

test("a deferred chunk is written after what React wrote, never inside it", async () => {
  const root = defineRootRoute()
    .config({ mode: "ssr" })
    .loader(() =>
      defer({
        early: new Promise<string>((resolve) => setTimeout(() => resolve("early"), 5)),
        late: new Promise<string>((resolve) => setTimeout(() => resolve("x".repeat(8192)), 20)),
      })
    )
    .layout(({ children, early, late }) => (
      <html lang="en">
        <head>
          <HeadContent />
        </head>
        <body>
          <Suspense fallback={<p>Loading</p>}>
            <Await resolve={early}>{(value) => <h1>{value}</h1>}</Await>
          </Suspense>
          <Suspense fallback={<p>Loading</p>}>
            <Await resolve={late}>{(value) => <h2>{value}</h2>}</Await>
          </Suspense>
          {children}
          <Scripts />
        </body>
      </html>
    ));
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .page(() => <p>page</p>);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/", route: page }],
    root,
  });

  const html = await (await app.handle(new Request("http://localhost/"))).text();

  const beforeDeferredChunks = html
    .split("<script>window.__FURIN_ROUTE_FRAME_STREAM__.")
    .slice(0, -1);
  // One frame more than the deferred fields: the query params the loaders read.
  expect(beforeDeferredChunks).toHaveLength(4);
  expect(beforeDeferredChunks.map((before) => before.slice(-9))).toEqual([
    "</script>",
    "</script>",
    "</script>",
    "</script>",
  ]);
});
