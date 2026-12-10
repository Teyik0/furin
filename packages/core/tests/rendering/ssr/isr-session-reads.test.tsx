import { afterEach, beforeEach, expect, test } from "bun:test";
import { treaty } from "@elysia/eden";
import { Elysia } from "elysia";
import { furinSync, useQuery } from "../../../src/client.ts";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { autoInvalidateRegistry } from "../../../src/server/auto-invalidate/registry.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { withInstance } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { parseDeferredNdjson } from "../../../src/shared/deferred-ndjson.ts";
import { type QuerySeed, queryTag } from "../../../src/shared/sync-query.ts";
import { mountProductionApp } from "../../support/production-app.ts";

const SESSION = "service-session-5d1c";
const ROUTE_TEMPLATE = /<template[^>]*id="__FURIN_ROUTE_FRAMES__"[^>]*>([\s\S]*?)<\/template>/;
let previousDevMode: boolean;
beforeEach(() => {
  previousDevMode = IS_DEV;
  __setDevMode(false);
  __resetCacheState();
});
afterEach(() => {
  __resetCacheState();
  __resetCompileContext();
  __setDevMode(previousDevMode);
});

async function transportedSeeds(payload: string): Promise<QuerySeed[]> {
  const { body } = new Response(payload);
  if (!body) {
    throw new Error("Route frame payload missing");
  }
  const { syncData } = await parseDeferredNdjson(body, undefined);
  return (syncData.__furinQueries as QuerySeed[] | undefined) ?? [];
}

/** An API the server client reaches with its own credentials: every read is session-bound. */
function serviceApi() {
  return treaty(
    new Elysia()
      .get("/stock", ({ set }) => {
        set.headers["x-furin-query"] = JSON.stringify({
          id: "/stock",
          scope: {},
          session: SESSION,
        });
        return { units: 4 };
      })
      .get("/prices", ({ set }) => {
        set.headers["x-furin-query"] = JSON.stringify({
          id: "/prices",
          scope: {},
          session: SESSION,
        });
        return { amount: 12 };
      })
  ).use(furinSync);
}

test("an ISR page never transports a session-bound read, as a seed or a useQuery handoff", async () => {
  const api = serviceApi();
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
  function Prices() {
    const { data } = useQuery(api.prices.get.live());
    return <p>price-{data?.amount ?? "none"}</p>;
  }
  const page = defineRoute("/")
    .config({ mode: "isr", revalidate: 60 })
    .loader(async () => ({
      // Returned whole: a seed with its body.
      stock: (await api.stock.get.live()).data ?? undefined,
      // Not returned whole: a dependency-only seed, then a useQuery handoff from the loader's read.
      amount: (await api.prices.get.live()).data?.amount,
    }))
    .page(({ stock }) => (
      <main>
        units-{stock?.units}
        <Prices />
      </main>
    ));
  const { app, instance } = await mountProductionApp({
    buildId: "isr-session-reads",
    pages: [{ pattern: "/catalog", route: page }],
    root,
  });
  const html = await (await app.handle(new Request("http://localhost/catalog"))).text();
  const navigation = await (
    await app.handle(new Request("http://localhost/catalog?_furin=data"))
  ).text();
  // The loader output itself is public: only the session-bound reads must stay out.
  expect(html).toContain("units-<!-- -->4");
  expect(html).toContain("price-<!-- -->none");
  expect(html).not.toContain(SESSION);
  expect(navigation).not.toContain(SESSION);
  // Nor a path the browser would adopt them by.
  const template = html.match(ROUTE_TEMPLATE)?.[1] ?? "";
  const transported = await Promise.all([
    transportedSeeds(template.replaceAll("&lt;", "<").replaceAll("&amp;", "&")),
    transportedSeeds(navigation),
  ]);
  for (const seeds of transported) {
    expect(seeds.length).toBeGreaterThan(0);
    expect(seeds.map((seed) => seed.path)).toEqual(seeds.map(() => undefined));
  }
  // Still a dependency of the cached page: invalidating the read purges it.
  expect(
    withInstance(instance, () =>
      autoInvalidateRegistry.pathsForTags([queryTag({ id: "/prices", scope: {} })])
    )
  ).toContain("/catalog");
});
