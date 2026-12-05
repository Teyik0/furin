import { afterEach, beforeEach, expect, test } from "bun:test";
import { Suspense } from "react";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { Await } from "../../../src/shared/await.tsx";
import { defer } from "../../../src/shared/defer.ts";
import { mountProductionApp } from "../../support/production-app.ts";

let previousDevMode: boolean;
beforeEach(() => {
  previousDevMode = IS_DEV;
  __setDevMode(false);
});
afterEach(() => {
  __resetCompileContext();
  __setDevMode(previousDevMode);
});

const root = defineRootRoute()
  .config({ mode: "ssr" })
  .loader(() =>
    defer({
      stats: new Promise<string>((_, reject) => setTimeout(() => reject(new Error("db down")), 5)),
    })
  )
  .layout(({ children, stats }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <Suspense fallback={<p>Loading</p>}>
          <Await resolve={stats}>{(value) => <p>{value}</p>}</Await>
        </Suspense>
        {children}
        <Scripts />
      </body>
    </html>
  ));

test.each([
  ["a slow sibling loader", "slow", 200],
  ["a sibling loader redirects", "redirect", 302],
  ["the shell fails to render", "shell", 500],
] as const)(
  "a defer() promise rejecting before Furin listens does not surface as an unhandled rejection when %s",
  async (_, scenario, status) => {
    const page = defineRoute("/p")
      .config({ mode: "ssr" })
      .loader(async ({ redirect }) => {
        await Bun.sleep(30);
        if (scenario === "redirect") {
          throw redirect("/login");
        }
        return {};
      })
      .page(() => {
        if (scenario === "shell") {
          throw new Error("shell failed");
        }
        return <p>page</p>;
      });
    const { app } = await mountProductionApp({
      buildId: "test",
      pages: [{ pattern: "/p", route: page }],
      root,
    });
    const response = await app.handle(new Request("http://localhost/p"));
    await response.text();
    // bun test fails the test when a rejection goes unhandled while it runs.
    await Bun.sleep(20);
    expect(response.status).toBe(status);
  }
);
