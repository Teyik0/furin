import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnyElysia } from "elysia";
import { type LiveLocales, revalidateTag } from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Two shops on one deployment, each with its own live locales.

const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");
const originalDevMode = IS_DEV;
const SHOPS: { [site: string]: LiveLocales } = {
  "shop-a.example": { defaultLocale: "fr", locales: ["fr", "en"] },
  "shop-b.example": { defaultLocale: "de", locales: ["de", "en"] },
};
const resolved: string[] = [];
const renders: string[] = [];
(globalThis as { siteRenders?: string[] }).siteRenders = renders;
let pagesDir: string;
let app: AnyElysia;

const get = (url: string) => app.handle(new Request(url));

beforeAll(async () => {
  __setDevMode(false);
  mkdirSync(TMP_ROOT, { recursive: true });
  pagesDir = mkdtempSync(join(TMP_ROOT, "site-i18n-"));
  writeFileSync(
    join(pagesDir, "__root.tsx"),
    `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute().config({ mode: "ssr" }).layout(({ children }) => (
  <html><head><HeadContent /></head><body>{children}<Scripts /></body></html>
));`
  );
  writeFileSync(
    join(pagesDir, "index.tsx"),
    `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/").config({ mode: "isr", revalidate: 60 }).page(() => <p>home</p>);`
  );
  // It records the site of each render.
  writeFileSync(
    join(pagesDir, "news.tsx"),
    `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/news")
  .config({ mode: "isr", revalidate: 60 })
  .loader((context) => {
    const { site } = context as unknown as { site: string };
    (globalThis as unknown as { siteRenders: string[] }).siteRenders.push(\`news:\${site}\`);
    return {};
  })
  .page(() => <p>news</p>);`
  );
  ({ app } = await mountProductionPages(
    { pagesDir, prefix: "", style: "tanstack" },
    "test",
    undefined,
    {
      locales: ["fr", "en", "de"],
      origin: (context) => `https://${(context as { site: string }).site}`,
      resolve: (context) => {
        const { site } = context as { site: string };
        resolved.push(site);
        return Promise.resolve(SHOPS[site] as LiveLocales);
      },
      tags: (context) => [`locales:${(context as { site: string }).site}`],
    },
    { key: (host) => host }
  ));
});

beforeEach(() => {
  resolved.length = 0;
});

afterAll(() => {
  __resetCacheState();
  __resetCompileContext();
  __clearInstanceRegistry();
  __setDevMode(originalDevMode);
  rmSync(pagesDir, { force: true, recursive: true });
});

test("each site resolves its own locales, once", async () => {
  const [a, b] = await Promise.all([get("http://shop-a.example/"), get("http://shop-b.example/")]);
  await get("http://shop-a.example/");

  expect(a.headers.get("location")).toBe("/fr");
  expect(b.headers.get("location")).toBe("/de");
  expect((await get("http://shop-b.example/fr")).status).toBe(404);
  expect(resolved.toSorted()).toEqual(["shop-a.example", "shop-b.example"]);
});

test("hreflang links list the site's locales on the site's origin", async () => {
  const html = await (await get("http://shop-a.example/fr")).text();

  expect(html).toContain('<link href="https://shop-a.example/en" hrefLang="en" rel="alternate"/>');
  expect(html).not.toContain("shop-b.example");
  expect(await (await get("http://shop-b.example/de")).text()).toContain(
    '<link href="https://shop-b.example/de" hrefLang="de" rel="alternate"/>'
  );
});

test("revalidateTag() of one site's locale tag resolves that site only", async () => {
  const page = await get("http://shop-a.example/fr");
  await get("http://shop-b.example/de");

  expect(page.headers.get("cache-tag")).toContain("locales:shop-a.example");
  expect(page.headers.get("cache-tag")).not.toContain("locales:shop-b.example");
  resolved.length = 0;

  await revalidateTag("locales:shop-a.example");
  await get("http://shop-a.example/fr");
  await get("http://shop-b.example/de");

  expect(resolved).toEqual(["shop-a.example"]);
});

test("revalidateTag() of one site's tag re-renders that site's cached pages only", async () => {
  const visit = async () => {
    await get("http://shop-a.example/en/news");
    await get("http://shop-b.example/en/news");
  };
  await visit();
  renders.length = 0;

  await revalidateTag("locales:shop-a.example");
  await visit();

  expect(renders).toEqual(["news:shop-a.example"]);
});
