import { afterEach, beforeEach, expect, test } from "bun:test";
import { t } from "elysia";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionApp } from "../../support/production-app.ts";
import { waitFor } from "../../support/wait.ts";

let previousDevMode: boolean;
beforeEach(() => {
  previousDevMode = IS_DEV;
  __setDevMode(false);
});
afterEach(() => {
  __resetCacheState();
  __resetCompileContext();
  __setDevMode(previousDevMode);
});

const root = defineRootRoute()
  .config({ mode: "ssg" })
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  ));

test("SSG warm-up never renders a dynamic route at a path a more specific route owns", async () => {
  const rendered: string[] = [];
  const dynamic = defineRoute("/blog/:slug")
    .config({ mode: "ssg", params: t.Object({ slug: t.String() }) })
    .staticParams(() => [{ slug: "new" }, { slug: "hello" }])
    .loader(({ params }) => {
      rendered.push(params.slug);
      return {};
    })
    .page(({ params }) => <main>{`post ${params.slug}`}</main>);
  const fixed = defineRoute("/blog/new")
    .config({ mode: "ssg" })
    .page(() => <main>new post form</main>);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [
      { pattern: "/blog/:slug", route: dynamic },
      { pattern: "/blog/new", route: fixed },
    ],
    root,
  });
  const server = app.listen(0);
  try {
    await waitFor(() => rendered.includes("hello"), "SSG warm-up never ran", 5000);
    await Bun.sleep(50);
    expect(rendered).not.toContain("new");
    const owned = await fetch(new URL("/blog/new", server.server?.url));
    expect(await owned.text()).toContain("new post form");
  } finally {
    await server.stop(true);
  }
});
