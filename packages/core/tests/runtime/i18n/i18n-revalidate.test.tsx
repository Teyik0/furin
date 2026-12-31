import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnyElysia } from "elysia";
import { type FurinI18nOptions, revalidateTag } from "../../../src/furin.ts";
import {
  __resetCacheState,
  waitForPendingISRRevalidations,
} from "../../../src/server/cache/index.ts";
import { hasPendingISRRevalidations } from "../../../src/server/cache/isr.ts";
import {
  createMemoryPageCache,
  type PageCacheAdapter,
} from "../../../src/server/cache/page-cache.ts";
import {
  type RuntimeCacheProvider,
  resetRuntimeCacheProvider,
  setRuntimeCacheProvider,
} from "../../../src/server/cache/runtime-cache.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";
import { waitFor } from "../../support/wait.ts";

/**
 * A platform's runtime cache (Vercel's) whose tag expiry drops its entries at
 * once, then answers only when `release()` is called.
 */
function slowExpiringCache() {
  const entries = new Map<string, { tags: readonly string[]; value: unknown }>();
  let gate: PromiseWithResolvers<void> | undefined;
  let expiring = false;
  const provider: RuntimeCacheProvider = {
    getCache: () => ({
      delete: (key) => {
        entries.delete(key);
        return Promise.resolve();
      },
      async expireTag(tag) {
        const tags = [tag].flat();
        for (const [key, entry] of entries) {
          if (entry.tags.some((candidate) => tags.includes(candidate))) {
            entries.delete(key);
          }
        }
        expiring = true;
        await gate?.promise;
      },
      get: (key) => Promise.resolve(entries.get(key)?.value ?? null),
      set: (key, value, options) => {
        entries.set(key, { tags: options?.tags ?? [], value });
        return Promise.resolve();
      },
    }),
  };
  return {
    expiring: () => expiring,
    hold: () => {
      gate = Promise.withResolvers<void>();
      expiring = false;
    },
    provider,
    release: () => gate?.resolve(),
  };
}

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, getLocale, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .notFound(() => <p>missing:{getLocale()}</p>)
  .layout(({ children, locale }) => (
    <html lang={locale}><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`,
  "index.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/")
  .config({ mode: "isr", revalidate: 3600 })
  .page(({ locale }) => <p>home:{locale}</p>);`,
};

const REVALIDATE = 60;

/** What the locale source answers: the live locales, or a failure. */
let live: { defaultLocale: string; locales: string[] } | "down" = {
  defaultLocale: "fr",
  locales: ["fr"],
};
let resolveCalls = 0;
let hold: Promise<void> = Promise.resolve();
const i18n: FurinI18nOptions = {
  locales: ["fr", "en", "de"],
  origin: "https://shop.example",
  resolve: async () => {
    resolveCalls += 1;
    const answer = live;
    await hold;
    if (answer === "down") {
      throw new Error("locale API down");
    }
    return { defaultLocale: answer.defaultLocale, locales: [...answer.locales] };
  },
  revalidate: REVALIDATE,
  tags: ["locales"],
};

describe.each(["local", "shared"] as const)("i18n.revalidate (%s cache)", (cache) => {
  let pagesDir: string;
  let app: AnyElysia;
  /** The page cache the replicas share, when `cache` is "shared". */
  const pageCache: PageCacheAdapter | undefined =
    cache === "shared" ? createMemoryPageCache() : undefined;
  let originalDevMode: boolean;
  /** The clock of the test, moved by hand. */
  let now: number;
  const get = async (path: string) => {
    const response = await app.handle(new Request(`http://localhost${path}`));
    return { body: await response.text(), status: response.status };
  };
  /** Moves the clock past the list's revalidation period. */
  const elapse = (seconds: number) => {
    now += seconds * 1000;
    setSystemTime(new Date(now));
  };

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    __setDevMode(false);
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "i18n-revalidate-"));
    for (const [path, source] of Object.entries(FILES)) {
      writeFileSync(join(pagesDir, path), source);
    }
    ({ app } = await mountProductionPages(
      { pagesDir, prefix: "", style: "tanstack" },
      "test",
      undefined,
      i18n,
      undefined,
      pageCache
    ));
  });

  beforeEach(async () => {
    now = Date.now();
    setSystemTime(new Date(now));
    live = { defaultLocale: "fr", locales: ["fr", "en"] };
    hold = Promise.resolve();
    await revalidateTag("locales");
    // Read and cached once, before each test counts.
    expect((await get("/fr")).status).toBe(200);
    resolveCalls = 0;
  });

  afterAll(() => {
    setSystemTime();
    __resetCacheState();
    __resetCompileContext();
    __clearInstanceRegistry();
    __setDevMode(originalDevMode);
    rmSync(pagesDir, { force: true, recursive: true });
  });

  test("serves the list known within the period, without reading it again", async () => {
    live = { defaultLocale: "fr", locales: ["fr", "en", "de"] };
    elapse(REVALIDATE - 1);

    expect((await get("/de")).status).toBe(404);
    await waitForPendingISRRevalidations();
    expect(resolveCalls).toBe(0);
  });

  test("serves a locale added once the list was read again, and the pages link to it", async () => {
    live = { defaultLocale: "fr", locales: ["fr", "en", "de"] };
    elapse(REVALIDATE);

    // Served the list known while it reads it again.
    expect((await get("/de")).status).toBe(404);
    await waitForPendingISRRevalidations();

    const added = await get("/de");
    expect(added.status).toBe(200);
    expect(added.body).toContain("home:<!-- -->de");
    // The cached page went with the old list: it links to the new locale.
    expect((await get("/fr")).body).toContain('hrefLang="de"');
  });

  test("stops serving a locale removed once the list was read again", async () => {
    expect((await get("/en")).body).toContain("home:<!-- -->en");
    live = { defaultLocale: "fr", locales: ["fr"] };
    elapse(REVALIDATE);

    expect((await get("/en")).status).toBe(200);
    await waitForPendingISRRevalidations();

    const removed = await get("/en");
    expect(removed.status).toBe(404);
    expect(removed.body).toContain("missing:<!-- -->en");
    expect((await get("/fr")).status).toBe(200);
    expect((await get("/fr")).body).not.toContain('hrefLang="en"');
  });

  test("keeps serving a changed list once read, even when the source fails right after", async () => {
    live = { defaultLocale: "fr", locales: ["fr", "de"] };
    elapse(REVALIDATE);
    expect((await get("/fr")).status).toBe(200);
    await waitForPendingISRRevalidations();
    expect(resolveCalls).toBe(1);

    live = "down";
    const statuses: number[] = [];
    for (const path of ["/de", "/en", "/fr", "/de", "/en"]) {
      // biome-ignore lint/performance/noAwaitInLoops: each request reads what the one before left.
      statuses.push((await get(path)).status);
    }
    expect(statuses).toEqual([200, 404, 200, 200, 404]);
    // The list read in the background was stored: no request read it again.
    expect(resolveCalls).toBe(1);
  });

  test.if(cache === "local")(
    "answers a request that misses while the changed list expires the old one with the new list",
    async () => {
      const platform = slowExpiringCache();
      setRuntimeCacheProvider(platform.provider);
      try {
        await revalidateTag("locales");
        expect((await get("/fr")).status).toBe(200);
        resolveCalls = 0;
        live = { defaultLocale: "fr", locales: ["fr", "de"] };
        platform.hold();
        elapse(REVALIDATE);

        expect((await get("/fr")).status).toBe(200);
        await waitFor(platform.expiring, "the changed list did not expire the old one", 2000);
        // Waited for by the platform until the new list is stored.
        expect(hasPendingISRRevalidations()).toBe(true);
        // The old list is gone and the new one not stored yet: this request must not read it.
        live = "down";
        const during = get("/de");
        platform.release();
        expect((await during).status).toBe(200);
        await waitForPendingISRRevalidations();
        expect((await get("/en")).status).toBe(404);
        expect(resolveCalls).toBe(1);
      } finally {
        platform.release();
        resetRuntimeCacheProvider();
      }
    }
  );

  test.if(cache === "local")(
    "does not store a changed list over a revalidateTag() that came while it expired the old one",
    async () => {
      const platform = slowExpiringCache();
      setRuntimeCacheProvider(platform.provider);
      try {
        await revalidateTag("locales");
        expect((await get("/fr")).status).toBe(200);
        live = { defaultLocale: "fr", locales: ["fr", "de"] };
        platform.hold();
        elapse(REVALIDATE);

        expect((await get("/fr")).status).toBe(200);
        await waitFor(platform.expiring, "the changed list did not expire the old one", 2000);
        // Elsewhere, the list changes again and its tags expire.
        live = { defaultLocale: "fr", locales: ["fr", "en", "de"] };
        const elsewhere = revalidateTag("locales");
        platform.release();
        await elsewhere;
        await waitForPendingISRRevalidations();

        expect((await get("/en")).status).toBe(200);
        expect((await get("/de")).status).toBe(200);
      } finally {
        platform.release();
        resetRuntimeCacheProvider();
      }
    }
  );

  test.if(cache === "shared")(
    "does not store a list read before another replica expired its tags",
    async () => {
      const gate = Promise.withResolvers<void>();
      hold = gate.promise;
      live = { defaultLocale: "fr", locales: ["fr", "de"] };
      elapse(REVALIDATE);
      expect((await get("/fr")).status).toBe(200);

      // Another replica changes the list during the read, and expires its tags.
      live = { defaultLocale: "fr", locales: ["fr", "en", "de"] };
      await pageCache?.invalidate({ kind: "tags", scope: "", tags: ["locales"] });
      gate.resolve();
      await waitForPendingISRRevalidations();

      expect((await get("/en")).status).toBe(200);
      expect((await get("/de")).status).toBe(200);
    }
  );

  test.if(cache === "shared")(
    "expires the pages of the old list a period later when the shared cache failed to",
    async () => {
      const shared = pageCache as PageCacheAdapter;
      expect((await get("/fr")).body).toContain('hrefLang="en"');
      live = { defaultLocale: "fr", locales: ["fr"] };
      const failing = spyOn(shared, "invalidate").mockRejectedValue(new Error("cache down"));
      try {
        elapse(REVALIDATE);
        await get("/fr");
        await waitForPendingISRRevalidations();
        expect(failing).toHaveBeenCalled();
      } finally {
        failing.mockRestore();
      }
      expect((await get("/fr")).body).toContain('hrefLang="en"');

      // The list no longer changes, but the pages still link to the old one.
      elapse(REVALIDATE);
      await get("/fr");
      await waitForPendingISRRevalidations();
      expect((await get("/fr")).body).not.toContain('hrefLang="en"');
    }
  );

  test("keeps the list known when reading it again fails, and tries again a period later", async () => {
    live = "down";
    elapse(REVALIDATE);

    expect((await get("/en")).status).toBe(200);
    await waitForPendingISRRevalidations();
    expect(resolveCalls).toBe(1);

    // Served as before, without asking the source again until a period passed.
    expect((await get("/en")).status).toBe(200);
    expect((await get("/fr")).status).toBe(200);
    await waitForPendingISRRevalidations();
    expect(resolveCalls).toBe(1);

    live = { defaultLocale: "fr", locales: ["fr"] };
    elapse(REVALIDATE);
    expect((await get("/en")).status).toBe(200);
    await waitForPendingISRRevalidations();
    expect((await get("/en")).status).toBe(404);
  });

  test("reads the list again once for requests that arrive together", async () => {
    const gate = Promise.withResolvers<void>();
    hold = gate.promise;
    elapse(REVALIDATE);

    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, index) => get(index % 2 === 0 ? "/fr" : "/en"))
    );
    expect(responses.map(({ status }) => status)).toEqual(new Array(10).fill(200));
    gate.resolve();
    await waitForPendingISRRevalidations();
    expect(resolveCalls).toBe(1);

    // An unchanged list is stored again: fresh for another period.
    await get("/fr");
    await waitForPendingISRRevalidations();
    expect(resolveCalls).toBe(1);
  });
});
