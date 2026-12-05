import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AnyElysia, Elysia } from "elysia";
import { furin } from "../../../src/furin.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .notFound(() => <p data-fallback="root-not-found">root not found</p>)
  .error(({ error }) => <p data-fallback="root-error">{error.message}</p>)
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body data-layout="root">{children}<Scripts /></body></html>
  ));`,
  "items/$id.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/items/$id")
  .config({ mode: "ssr", params: t.Object({ id: t.Numeric() }) })
  .loader(({ params }) => ({ id: params.id }))
  .page(({ id }) => <p data-page="item">{id}</p>);`,
  "search.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/search")
  .config({ mode: "ssr", query: t.Object({ page: t.Numeric() }) })
  .loader(({ query }) => ({ page: query.page }))
  .error(({ error }) => <p data-fallback="search-error">{error.message}</p>)
  .page(({ page }) => <p data-page="search">{page}</p>);`,
  "shop/route.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/shop")
  .config({ mode: "ssr", query: t.Object({ currency: t.Optional(t.Literal("eur")) }) })
  .loader(() => ({ shop: "shop" }))
  .layout(({ children }) => <section data-layout="shop">{children}</section>);`,
  "shop/index.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/shop/")
  .config({ mode: "ssr" })
  .page(() => <p data-page="shop">shop</p>);`,
};

describe.each(["development", "production"] as const)("%s", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "invalid-input-"));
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

  test("valid input renders the page", async () => {
    const item = await app.handle(new Request("http://localhost/items/7"));
    const search = await app.handle(new Request("http://localhost/search?page=2"));
    expect(item.status).toBe(200);
    expect(await item.text()).toContain('data-page="item"');
    expect(search.status).toBe(200);
    expect(await search.text()).toContain('data-page="search"');
  });

  // No loader runs: the failure belongs to the first segment that needs
  // loader data, so layouts without a loader stay rendered around it.
  test("invalid params render the not-found boundary with 404", async () => {
    const response = await app.handle(new Request("http://localhost/items/abc"));
    const html = await response.text();
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(html).toContain('data-fallback="root-not-found"');
    expect(html).toContain('data-layout="root"');
  });

  test("invalid query renders the page's error boundary with 400", async () => {
    const response = await app.handle(new Request("http://localhost/search?page=x"));
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(html).toContain('data-fallback="search-error"');
    expect(html).toContain("Invalid query");
    expect(html).toContain('data-layout="root"');
  });

  test("a layout's invalid query renders the error boundary with 400", async () => {
    const valid = await app.handle(new Request("http://localhost/shop?currency=eur"));
    const invalid = await app.handle(new Request("http://localhost/shop?currency=usd"));
    expect(valid.status).toBe(200);
    expect(invalid.status).toBe(400);
    const html = await invalid.text();
    expect(html).toContain('data-fallback="root-error"');
    expect(html).toContain('data-layout="root"');
    expect(html).not.toContain('data-layout="shop"');
  });

  test("navigation data carries the same failures for the client to render inline", async () => {
    const item = await app.handle(new Request("http://localhost/items/abc?_furin=data"));
    const search = await app.handle(new Request("http://localhost/search?page=x&_furin=data"));
    expect(item.headers.get("content-type")).toContain("application/x-ndjson");
    expect(search.headers.get("content-type")).toContain("application/x-ndjson");
    expect(search.status).toBe(400);
    expect(await item.text()).toContain("notFound");
    expect(await search.text()).toContain("Invalid query");
  });
});
