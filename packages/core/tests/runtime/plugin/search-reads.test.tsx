import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AnyElysia, Elysia } from "elysia";
import { furin } from "../../../src/furin.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { parseDeferredNdjson } from "../../../src/shared/deferred-ndjson.ts";
import { navigationDataHref } from "../../../src/shared/navigation-data.ts";
import { SEARCH_READS_KEY } from "../../../src/shared/search-reads.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`,
  "products.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/products")
  .config({
    mode: "ssr",
    query: t.Object({
      category: t.Optional(t.String()),
      edit: t.Optional(t.String()),
      page: t.Optional(t.String()),
    }),
  })
  .loader(({ query }) => ({ category: query.category ?? "all" }))
  .head(({ query }) => ({ meta: [{ title: \`Products, page \${query.page ?? "1"}\` }] }))
  .page(({ category }) => <p>{category}</p>);`,
  "reviews.tsx": `import { defer, defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/reviews")
  .config({ mode: "ssr", query: t.Object({ sort: t.Optional(t.String()) }) })
  .loader(({ query }) =>
    defer({
      reviews: (async () => {
        await Bun.sleep(1);
        return [query.sort ?? "new"];
      })(),
    })
  )
  .page(() => <p>reviews</p>);`,
};

async function navigationData(app: AnyElysia, path: string) {
  const response = await app.handle(new Request(`http://localhost${navigationDataHref(path)}`));
  const body = response.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  return parseDeferredNdjson(body, undefined);
}

describe.each(["development", "production"] as const)("%s", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "search-reads-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    if (mode === "development") {
      __setDevMode(true);
      app = new Elysia().use(await furin({ pagesDir, style: "tanstack" }));
    } else {
      __setDevMode(false);
      ({ app } = await mountProductionPages({ pagesDir, prefix: "", style: "tanstack" }, ""));
    }
  });

  afterAll(() => {
    __resetCompileContext();
    __clearInstanceRegistry();
    __setDevMode(originalDevMode);
    if (typeof pagesDir === "string") {
      rmSync(pagesDir, { force: true, recursive: true });
    }
  });

  test("navigation data lists the params the loader and head() read", async () => {
    const { syncData } = await navigationData(app, "/products?category=a&edit=7");
    expect(syncData[SEARCH_READS_KEY]).toEqual(["category", "page"]);
  });

  test("the document embeds the params the loader and head() read", async () => {
    const response = await app.handle(new Request("http://localhost/products?category=a"));
    expect(await response.text()).toContain(`"${SEARCH_READS_KEY}":["category","page"]`);
  });

  test("deferred data streams the params read once it settled", async () => {
    const { deferredPromises, syncData } = await navigationData(app, "/reviews?sort=top");
    expect(syncData).not.toHaveProperty(SEARCH_READS_KEY);
    expect(await deferredPromises[SEARCH_READS_KEY]).toEqual(["sort"]);
  });
});
