import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import {
  defineRootRoute,
  defineRoute,
  HeadContent,
  notFound,
  Scripts,
} from "../../../src/furin.ts";
import {
  __resetCacheState,
  waitForPendingISRRevalidations,
} from "../../../src/server/cache/index.ts";
import { createMemoryPageCache } from "../../../src/server/cache/page-cache.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionApp } from "../../support/production-app.ts";
import { waitFor } from "../../support/wait.ts";

const originalDevMode = IS_DEV;
beforeAll(() => __setDevMode(false));
afterAll(() => __setDevMode(originalDevMode));
afterEach(() => {
  setSystemTime();
  __resetCacheState();
  __resetCompileContext();
  __clearInstanceRegistry();
});

const root = defineRootRoute()
  .config({ mode: "ssr" })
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

const REVALIDATE = 60;
const EXPIRE = 600;

/** What the product API answers: a name, nothing (404) or a failure. */
type Product = { name: string } | "gone" | "down";

type Page = "isr" | "ppr";

/**
 * One replica serving `/product`, an ISR page whose loader reads `product()`:
 * a whole document, or a public shell around a request loader (PPR).
 */
async function productSite(
  cache: "local" | "shared",
  page: Page,
  product: () => Product | Promise<Product>
) {
  let renders = 0;
  let releases = 0;
  const memory = createMemoryPageCache();
  const shared = {
    ...memory,
    release: (input: Parameters<typeof memory.release>[0]) => {
      releases += 1;
      return memory.release(input);
    },
  };
  const terminal = defineRoute("/terminal").config({
    expire: EXPIRE,
    mode: "isr",
    revalidate: REVALIDATE,
  });
  const { app } = await mountProductionApp({
    buildId: "build",
    pageCache: cache === "shared" ? shared : undefined,
    pages: [
      {
        pattern: "/product",
        requestKeys: page === "ppr" ? ["visitor"] : [],
        route: (page === "ppr" ? terminal.requestLoader(() => ({ visitor: "alice" })) : terminal)
          .loader(async () => {
            renders += 1;
            const current = await product();
            if (current === "gone") {
              return notFound();
            }
            if (current === "down") {
              throw new Error("product API down");
            }
            return current;
          })
          .page(({ name }) => <p>product:{name}</p>),
      },
    ],
    root,
  });
  const get = async () => {
    const response = await app.handle(new Request("http://localhost/product"));
    return { body: await response.text(), status: response.status };
  };
  return { get, releases: () => releases, renders: () => renders };
}

/** Moves the clock `seconds` past `start`. */
function at(start: number, seconds: number): void {
  setSystemTime(new Date(start + seconds * 1000));
}

describe.each([
  ["local", "isr"],
  ["shared", "isr"],
  ["local", "ppr"],
  ["shared", "ppr"],
] as const)("an ISR page regenerated (%s cache, %s)", (cache, page) => {
  test("answers 404 once its regeneration found nothing, then the page again when it comes back", async () => {
    let product: Product = { name: "saffron" };
    const site = await productSite(cache, page, () => product);
    const start = Date.now();
    setSystemTime(new Date(start));
    expect(await site.get()).toMatchObject({ status: 200 });

    product = "gone";
    at(start, REVALIDATE + 1);
    // The stale page is served while it regenerates.
    expect((await site.get()).body).toContain("product:<!-- -->saffron");
    await waitForPendingISRRevalidations();

    const after = await site.get();
    expect(after.status).toBe(404);
    expect(after.body).not.toContain("saffron");
    expect((await site.get()).status).toBe(404);

    product = { name: "saffron gold" };
    const back = await site.get();
    expect(back.status).toBe(200);
    expect(back.body).toContain("product:<!-- -->saffron gold");
    // Cached again: the next request renders nothing.
    const renders = site.renders();
    expect((await site.get()).body).toContain("saffron gold");
    expect(site.renders()).toBe(renders);
  });

  test("keeps the page until expire when its regeneration fails", async () => {
    let product: Product = { name: "saffron" };
    const site = await productSite(cache, page, () => product);
    const start = Date.now();
    setSystemTime(new Date(start));
    expect(await site.get()).toMatchObject({ status: 200 });

    product = "down";
    at(start, REVALIDATE + 1);
    expect((await site.get()).body).toContain("product:<!-- -->saffron");
    await waitForPendingISRRevalidations();
    at(start, EXPIRE - 1);
    const kept = await site.get();
    expect(kept.status).toBe(200);
    expect(kept.body).toContain("product:<!-- -->saffron");
    await waitForPendingISRRevalidations();

    // Past expire, the page renders before the response, and the failure shows.
    at(start, EXPIRE + 1);
    const expired = await site.get();
    expect(expired.status).toBe(500);
    expect(expired.body).not.toContain("saffron");
  });

  test.if(cache === "shared" && page === "ppr")(
    "a 404 regenerated past its lease leaves the shell a newer regeneration stored",
    async () => {
      let product: Product | Promise<Product> = { name: "saffron" };
      const site = await productSite(cache, page, () => product);
      const start = Date.now();
      setSystemTime(new Date(start));
      expect(await site.get()).toMatchObject({ status: 200 });

      // A regeneration that ends in a 404 long after its 30 seconds lease.
      const slow = Promise.withResolvers<Product>();
      product = slow.promise;
      at(start, REVALIDATE + 1);
      expect((await site.get()).body).toContain("product:<!-- -->saffron");

      // A newer regeneration takes the lease again and stores the page.
      at(start, REVALIDATE + 32);
      product = { name: "saffron gold" };
      expect((await site.get()).body).toContain("product:<!-- -->saffron");
      await waitForPendingISRRevalidations();
      expect((await site.get()).body).toContain("product:<!-- -->saffron gold");

      const releases = site.releases();
      slow.resolve("gone");
      await waitFor(() => site.releases() > releases, "the slow regeneration did not end", 2000);

      // The API fails now: the newer shell is still there to serve.
      product = "down";
      const kept = await site.get();
      expect(kept.status).toBe(200);
      expect(kept.body).toContain("product:<!-- -->saffron gold");
    }
  );
});
