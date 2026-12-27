import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  defineRootRoute,
  defineRoute,
  HeadContent,
  notFound,
  Scripts,
} from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import {
  createMemoryPageCache,
  type PageCacheAdapter,
} from "../../../src/server/cache/page-cache.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionApp } from "../../support/production-app.ts";
import { waitFor } from "../../support/wait.ts";

const originalDevMode = IS_DEV;
beforeAll(() => __setDevMode(false));
afterAll(() => __setDevMode(originalDevMode));
afterEach(() => {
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

/** One server replica whose ISR page is a 404, which no cache stores. */
async function missingPageReplica(pageCache: PageCacheAdapter, load: () => Promise<void>) {
  const { app } = await mountProductionApp({
    buildId: "build",
    pageCache,
    pages: [
      {
        pattern: "/missing",
        route: defineRoute("/terminal")
          .config({ mode: "isr", revalidate: 60 })
          .loader(async () => {
            await load();
            return notFound();
          })
          .page(() => null),
      },
    ],
    root,
  });
  return () => app.handle(new Request("http://localhost/missing"));
}

test("concurrent requests for a page no cache stores render together once the first ends", async () => {
  const cache = createMemoryPageCache();
  let leases = 0;
  const gate = Promise.withResolvers<void>();
  let renders = 0;
  const request = await missingPageReplica(
    {
      ...cache,
      acquire: (wanted) => {
        leases += 1;
        return cache.acquire(wanted);
      },
    },
    async () => {
      renders += 1;
      await gate.promise;
    }
  );

  const responses = Array.from({ length: 10 }, request);
  await waitFor(() => renders === 1, "the first render did not start", 2000);
  gate.resolve();

  expect((await Promise.all(responses)).map(({ status }) => status)).toEqual(
    new Array(10).fill(404)
  );
  expect(leases).toBe(1);
});

test("a render that waited for another replica in vain does not hold up the others", async () => {
  const cache = createMemoryPageCache();
  const asked: Parameters<PageCacheAdapter["acquire"]>[0][] = [];
  let leaseWasFree = false;
  const request = await missingPageReplica(
    {
      ...cache,
      acquire: (wanted) => {
        asked.push(wanted);
        return cache.acquire(wanted);
      },
    },
    async () => {
      const probe = asked.at(-1);
      leaseWasFree = probe !== undefined && (await cache.acquire(probe)) !== null;
    }
  );
  await request();
  const [input] = asked;
  if (input === undefined) {
    throw new Error("The render took no lease");
  }
  // Another replica renders the page.
  const lease = await cache.acquire(input);
  if (lease === null) {
    throw new Error("The other replica took no lease");
  }

  const waiting = request();
  await waitFor(() => asked.length === 2, "the render did not ask for the lease", 2000);
  await cache.release({ identity: input.identity, lease });

  expect((await waiting).status).toBe(404);
  expect(leaseWasFree).toBe(true);
}, 15_000);
