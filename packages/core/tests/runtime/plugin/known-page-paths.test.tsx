import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AnyElysia, Elysia, t } from "elysia";
import {
  defineRootRoute,
  defineRoute,
  furin,
  HeadContent,
  knownPagePaths,
  Scripts,
} from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionApp, mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`,
  "index.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/")
  .config({ mode: "ssg" })
  .page(() => <p>home</p>);`,
  "about.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/about")
  .config({ mode: "ssr" })
  .page(() => <p>about</p>);`,
  "blog/$slug.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/blog/$slug")
  .config({ mode: "ssg", params: t.Object({ slug: t.String() }) })
  .staticParams(() => [{ slug: "hello" }, { slug: "world" }])
  .page(() => <p>post</p>);`,
  "users/$id.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/users/$id")
  .config({ mode: "ssr", params: t.Object({ id: t.String() }) })
  .page(() => <p>user</p>);`,
};

const withSitemapData = (app: AnyElysia) =>
  new Elysia().use(app).get("/known-paths", () => knownPagePaths());

describe.each(["development", "production"] as const)("%s", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "known-page-paths-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    if (mode === "development") {
      __setDevMode(true);
      app = withSitemapData(new Elysia().use(await furin({ pagesDir, style: "tanstack" })));
    } else {
      __setDevMode(false);
      const mounted = await mountProductionPages(
        { pagesDir, prefix: "", style: "tanstack" },
        "test"
      );
      app = withSitemapData(mounted.app);
    }
  });

  afterAll(() => {
    __resetCacheState();
    __resetCompileContext();
    __clearInstanceRegistry();
    __setDevMode(originalDevMode);
    if (typeof pagesDir === "string") {
      rmSync(pagesDir, { force: true, recursive: true });
    }
  });

  test("lists static pages and staticParams() paths, never a dynamic page without them", async () => {
    const response = await app.handle(new Request("http://localhost/known-paths"));
    const paths = (await response.json()) as { path: string; prefix: string }[];

    expect(paths.map(({ path }) => path).toSorted()).toEqual([
      "/",
      "/about",
      "/blog/hello",
      "/blog/world",
    ]);
    expect(paths.every(({ prefix }) => prefix === "")).toBe(true);
  });
});

describe("a prefixed mount", () => {
  let originalDevMode: boolean;
  beforeEach(() => {
    originalDevMode = IS_DEV;
    __setDevMode(false);
  });
  afterEach(() => {
    __resetCacheState();
    __resetCompileContext();
    __clearInstanceRegistry();
    __setDevMode(originalDevMode);
  });

  test("lists its paths the way its links write them, under the prefix", async () => {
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
    const post = defineRoute("/blog/:slug")
      .config({ mode: "ssg", params: t.Object({ slug: t.String() }) })
      .staticParams(() => [{ slug: "hello" }])
      .page(() => <main>post</main>);
    const { app } = await mountProductionApp({
      buildId: "test",
      pages: [{ pattern: "/blog/:slug", route: post }],
      prefix: "/docs",
      root,
    });

    const response = await withSitemapData(app).handle(new Request("http://localhost/known-paths"));

    expect(await response.json()).toEqual([{ path: "/docs/blog/hello", prefix: "/docs" }]);
  });
});
