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
