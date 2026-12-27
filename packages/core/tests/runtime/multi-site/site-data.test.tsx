import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnyElysia } from "elysia";
import { type FurinI18nOptions, type LiveLocales, revalidateTag } from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import {
  createMemoryPageCache,
  type PageCacheAdapter,
} from "../../../src/server/cache/page-cache.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Two shops on one deployment: each resolves its store once, which i18n and
// every loader read.

interface Store {
  locales: LiveLocales["locales"];
  name: string;
}

const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");
const originalDevMode = IS_DEV;
const STORES: { [site: string]: Store } = {
  "shop-a.example": { locales: ["fr"], name: "Shop A" },
  "shop-b.example": { locales: ["de"], name: "Shop B" },
};
const lookups: string[] = [];
let pagesDir: string;
let app: AnyElysia;

const get = (url: string) => app.handle(new Request(url)).then((response) => response.text());

const I18N: FurinI18nOptions = {
  locales: ["fr", "de"],
  resolve: (context) => {
    const { siteData } = context as unknown as { siteData: Store | null };
    const locales = siteData?.locales ?? ["fr"];
    return Promise.resolve({ defaultLocale: locales[0] ?? "fr", locales });
  },
  tags: ["locales"],
};

function writePages(dir: string): void {
  writeFileSync(
    join(dir, "__root.tsx"),
    `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .loader((context) => ({ storeName: (context as unknown as { siteData: { name: string } | null }).siteData?.name ?? "unknown" }))
  .layout(({ children, storeName }) => (
    <html><head><HeadContent /></head><body><header>{storeName}</header>{children}<Scripts /></body></html>
  ));`
  );
  writeFileSync(
    join(dir, "index.tsx"),
    `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/")
  .config({ mode: "isr", revalidate: 60 })
  .loader((context) => ({ title: \`home of \${(context as unknown as { siteData: { name: string } | null }).siteData?.name ?? "unknown"}\` }))
  .page(({ title }) => <p>{title}</p>);`
  );
}

const mountShops = (dir: string, pageCache: PageCacheAdapter | undefined) =>
  mountProductionPages(
    { pagesDir: dir, prefix: "", style: "tanstack" },
    "test",
    undefined,
    I18N,
    {
      key: (host) => host.toLowerCase(),
      resolve: ({ site }) => {
        lookups.push(site);
        return Promise.resolve(STORES[site] ?? null);
      },
      tags: ({ site }) => [`host:${site}`],
    },
    pageCache
  );

beforeAll(async () => {
  __setDevMode(false);
  mkdirSync(TMP_ROOT, { recursive: true });
  pagesDir = mkdtempSync(join(TMP_ROOT, "site-data-"));
  writePages(pagesDir);
  ({ app } = await mountShops(pagesDir, undefined));
});

beforeEach(() => {
  __resetCacheState();
  lookups.length = 0;
});

afterAll(() => {
  __resetCacheState();
  __resetCompileContext();
  __clearInstanceRegistry();
  __setDevMode(originalDevMode);
  rmSync(pagesDir, { force: true, recursive: true });
});

test("a site's data is resolved once, then read by i18n and every loader", async () => {
  const html = await get("http://SHOP-A.example/fr");

  expect(html).toContain("<header>Shop A</header>");
  expect(html).toContain("home of Shop A");
  expect(lookups).toEqual(["shop-a.example"]);
});

test("revalidateTag() of a site's tag resolves that site's data again, and re-renders its pages", async () => {
  await get("http://shop-a.example/fr");
  await get("http://shop-b.example/de");
  lookups.length = 0;
  const original = STORES["shop-a.example"] as Store;
  STORES["shop-a.example"] = { ...original, name: "Shop A2" };

  try {
    await revalidateTag("host:shop-a.example");
    const html = await get("http://shop-a.example/fr");
    await get("http://shop-b.example/de");

    expect(html).toContain("home of Shop A2");
    expect(lookups).toEqual(["shop-a.example"]);
  } finally {
    STORES["shop-a.example"] = original;
  }
});

test("concurrent requests of a site share one resolution", async () => {
  await revalidateTag(["host:shop-a.example", "host:shop-b.example"]);
  await Promise.all([
    get("http://shop-a.example/fr"),
    get("http://shop-a.example/fr"),
    get("http://shop-b.example/de"),
  ]);

  expect(lookups.toSorted()).toEqual(["shop-a.example", "shop-b.example"]);
});

test("an unknown site's null data is cached like any other", async () => {
  expect(await get("http://unknown.example/fr")).toContain("home of unknown");
  await get("http://unknown.example/fr");

  expect(lookups).toEqual(["unknown.example"]);
});

test("locales derived from site data follow it when its tag is revalidated", async () => {
  await revalidateTag(["host:shop-a.example"]);
  expect((await app.handle(new Request("http://shop-a.example/de"))).status).toBe(404);
  const original = STORES["shop-a.example"] as Store;
  STORES["shop-a.example"] = { ...original, locales: ["fr", "de"] };

  try {
    await revalidateTag("host:shop-a.example");

    expect((await app.handle(new Request("http://shop-a.example/de"))).status).toBe(200);
  } finally {
    STORES["shop-a.example"] = original;
    await revalidateTag("host:shop-a.example");
  }
});

test("two applications on the same prefix keep their own site data for one host", async () => {
  const otherDir = mkdtempSync(join(TMP_ROOT, "site-data-other-"));
  writePages(otherDir);
  try {
    const other = await mountProductionPages(
      { pagesDir: otherDir, prefix: "", style: "tanstack" },
      "test",
      undefined,
      I18N,
      {
        key: (host) => host.toLowerCase(),
        resolve: () => Promise.resolve({ locales: ["fr"], name: "Other shop" }),
        tags: ({ site }) => [`host:${site}`],
      }
    );

    expect(await get("http://shop-a.example/fr")).toContain("home of Shop A");
    expect(
      await other.app
        .handle(new Request("http://shop-a.example/fr"))
        .then((response) => response.text())
    ).toContain("home of Other shop");
  } finally {
    rmSync(otherDir, { force: true, recursive: true });
  }
});

test("with a shared page cache, another replica's revalidateTag() reaches the site's data and locales", async () => {
  const replicaDir = mkdtempSync(join(TMP_ROOT, "site-data-replica-"));
  writePages(replicaDir);
  const pageCache = createMemoryPageCache();
  const { app: replica } = await mountShops(replicaDir, pageCache);
  const request = (path: string) => replica.handle(new Request(`http://shop-a.example${path}`));
  const original = STORES["shop-a.example"] as Store;

  try {
    expect((await request("/de")).status).toBe(404);
    await request("/fr");
    expect(lookups).toEqual(["shop-a.example"]);
    STORES["shop-a.example"] = { locales: ["fr", "de"], name: "Shop A2" };

    // What the other replica's revalidateTag() leaves in the store they share.
    await pageCache.invalidate({ kind: "tags", scope: "", tags: ["host:shop-a.example"] });

    expect(await (await request("/fr")).text()).toContain("home of Shop A2");
    expect((await request("/de")).status).toBe(200);
    expect(lookups).toEqual(["shop-a.example", "shop-a.example"]);
  } finally {
    STORES["shop-a.example"] = original;
    rmSync(replicaDir, { force: true, recursive: true });
  }
});

test("a shared page cache that fails to store site data stores it on the next request", async () => {
  const replicaDir = mkdtempSync(join(TMP_ROOT, "site-data-commit-"));
  writePages(replicaDir);
  const pageCache = createMemoryPageCache();
  let failures = 1;
  const { app: replica } = await mountShops(replicaDir, {
    ...pageCache,
    commit: (input) => {
      if (input.identity.key.includes(":site#") && failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("store unavailable"));
      }
      return pageCache.commit(input);
    },
  });
  const request = () => replica.handle(new Request("http://shop-b.example/fr?q=1"));

  try {
    await request();
    await pageCache.invalidate({ kind: "tags", scope: "", tags: ["locales"] });
    await request();
    await pageCache.invalidate({ kind: "tags", scope: "", tags: ["locales"] });
    await request();
    expect(lookups).toEqual(["shop-b.example", "shop-b.example"]);
  } finally {
    rmSync(replicaDir, { force: true, recursive: true });
  }
});
