import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnyElysia } from "elysia";
import { type FurinI18nOptions, notFound } from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import type { FurinSiteOptions } from "../../../src/server/site.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// A Host that names no shop: `i18n.resolve()` or `site.resolve()` calls notFound().

const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");
const originalDevMode = IS_DEV;
const KNOWN = "shop-a.example";
let pagesDir: string | undefined;

async function mountShop(
  i18n: FurinI18nOptions | undefined,
  site: FurinSiteOptions
): Promise<AnyElysia> {
  __setDevMode(false);
  mkdirSync(TMP_ROOT, { recursive: true });
  pagesDir = mkdtempSync(join(TMP_ROOT, "site-not-found-"));
  writeFileSync(
    join(pagesDir, "__root.tsx"),
    `import { defineRootRoute, getLocale, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .notFound(() => <p>no shop ${i18n === undefined ? "" : "in {getLocale()}"}</p>)
  .layout(({ children }) => (
    <html><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`
  );
  writeFileSync(
    join(pagesDir, "index.tsx"),
    `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/")
  .config({ mode: "isr", revalidate: 60 })
  .loader(() => ({ title: "home" }))
  .page(({ title }) => <p>{title}</p>);`
  );
  const { app } = await mountProductionPages(
    { pagesDir, prefix: "", style: "tanstack" },
    "test",
    undefined,
    i18n,
    site
  );
  return app;
}

afterEach(() => {
  __resetCacheState();
  __resetCompileContext();
  __clearInstanceRegistry();
  __setDevMode(originalDevMode);
  if (pagesDir) {
    rmSync(pagesDir, { force: true, recursive: true });
  }
});

const key = (host: string) => host;
const locales = { defaultLocale: "en", locales: ["en", "fr"] };
const SHOP_DATA: FurinSiteOptions = {
  key,
  resolve: async ({ site }) => (site === KNOWN ? { name: "Shop A" } : notFound()),
  tags: ({ site }) => [`shop:${site}`],
};
const siteOf = (context: unknown) => (context as { site: string }).site;

test("notFound() in i18n.resolve() answers 404, with or without a locale in the URL", async () => {
  const app = await mountShop(
    {
      locales: ["en", "fr"],
      resolve: async (context) => (siteOf(context) === KNOWN ? locales : notFound()),
      tags: ["locales"],
    },
    { key }
  );

  for (const [path, locale] of [
    ["/", "en"],
    ["/fr", "fr"],
    ["/missing", "en"],
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: each URL is checked on its own.
    const response = await app.handle(new Request(`http://unknown.example${path}`));
    expect(response.status, path).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).toContain(`no shop in <!-- -->${locale}`);
  }
  const data = await app.handle(new Request("http://unknown.example/en?_furin=data"));
  expect(data.status).toBe(404);
  expect((await app.handle(new Request(`http://${KNOWN}/en`))).status).toBe(200);
});

test("notFound() in site.resolve() answers 404 under i18n", async () => {
  const app = await mountShop(
    { locales: ["en", "fr"], resolve: async () => locales, tags: ["locales"] },
    SHOP_DATA
  );

  const headers = { "accept-language": "fr-CH, fr;q=0.9" };
  const response = await app.handle(new Request("http://unknown.example/", { headers }));
  expect(response.status).toBe(404);
  expect(await response.text()).toContain("no shop in <!-- -->fr");
  expect((await app.handle(new Request(`http://${KNOWN}/en`))).status).toBe(200);
});

test("notFound() in site.resolve() answers 404 without i18n", async () => {
  const app = await mountShop(undefined, SHOP_DATA);

  const response = await app.handle(new Request("http://unknown.example/"));
  expect(response.status).toBe(404);
  expect(await response.text()).toContain("no shop");
  expect((await app.handle(new Request(`http://${KNOWN}/`))).status).toBe(200);
});
