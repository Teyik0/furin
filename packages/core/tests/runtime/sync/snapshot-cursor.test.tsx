import { afterAll, afterEach, expect, test } from "bun:test";
import { treaty } from "@elysia/eden";
import { Elysia } from "elysia";
import { furinSync as furinSyncClient, useQuery } from "../../../src/client.ts";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import type { SyncAdapter, SyncNotifier } from "../../../src/server/sync/adapter.ts";
import { furinSync } from "../../../src/server/sync/plugin.ts";
import { defer } from "../../../src/shared/defer.ts";
import { mountProductionApp } from "../../support/production-app.ts";

const previousDevMode = IS_DEV;
__setDevMode(false);
// Each test mounts an app of its own under the same prefix.
afterEach(() => {
  __resetCompileContext();
});
afterAll(() => {
  __setDevMode(previousDevMode);
});

const rootRoute = defineRootRoute()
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

test("a rendered page carries the journal cursor read before its loaders ran", async () => {
  let cursor = 1099;
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve(String(cursor)),
    beginMutation: () => Promise.reject(new Error("not used")),
    completeMutation: () => Promise.reject(new Error("not used")),
    currentCursor: () => Promise.resolve(String(cursor)),
    readChanges: () => Promise.reject(new Error("not used")),
    renewMutation: () => Promise.reject(new Error("not used")),
    scope: "host-local",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .loader(() => {
      // A write committed while the loader reads: the snapshot may or may not include it.
      cursor += 1;
      return { value: "board" };
    })
    .page(({ value }) => <main>{value}</main>);
  const { app } = await mountProductionApp({
    buildId: crypto.randomUUID(),
    pages: [{ pattern: "/", route: page }],
    root: rootRoute,
    sync: { adapter, notifier, principal: () => "alice" },
  });
  const html = await (await app.handle(new Request("http://localhost:3000/"))).text();
  expect(html).toContain(
    '<script id="__FURIN_SYNC__" type="application/json">{"path":"/_furin/sync","cursor":"1099"}</script>'
  );
});

test("an error document also carries the journal cursor read before its loaders ran", async () => {
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("42"),
    beginMutation: () => Promise.reject(new Error("not used")),
    completeMutation: () => Promise.reject(new Error("not used")),
    currentCursor: () => Promise.resolve("42"),
    readChanges: () => Promise.reject(new Error("not used")),
    renewMutation: () => Promise.reject(new Error("not used")),
    scope: "host-local",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };
  const page = defineRoute("/broken")
    .config({ mode: "ssr" })
    .loader(() => {
      throw new Error("database down");
    })
    .page(() => <main>never</main>);
  const { app } = await mountProductionApp({
    buildId: crypto.randomUUID(),
    pages: [{ pattern: "/broken", route: page }],
    root: rootRoute,
    sync: { adapter, notifier, principal: () => "alice" },
  });
  const response = await app.handle(new Request("http://localhost:3000/broken"));
  expect(response.status).toBe(500);
  expect(await response.text()).toContain('{"path":"/_furin/sync","cursor":"42"}');
});

test("a document with a deferred value carries the cursor and renders its live reads", async () => {
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("42"),
    beginMutation: () => Promise.reject(new Error("not used")),
    completeMutation: () => Promise.reject(new Error("not used")),
    currentCursor: () => Promise.resolve("42"),
    readChanges: () => Promise.reject(new Error("not used")),
    renewMutation: () => Promise.reject(new Error("not used")),
    scope: "host-local",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };
  const sync = { adapter, notifier, principal: () => "alice" };
  const api = treaty(
    new Elysia().use(furinSync(sync)).get("/cards", () => [{ title: "From the loader" }])
  ).use(furinSyncClient);
  function Cards() {
    const { data } = useQuery(api.cards.get.live());
    return <main>{data?.[0]?.title}</main>;
  }
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .loader(async () =>
      defer({ cards: (await api.cards.get.live()).data, later: Promise.resolve("later") })
    )
    .page(() => <Cards />);
  const { app } = await mountProductionApp({
    buildId: crypto.randomUUID(),
    pages: [{ pattern: "/", route: page }],
    root: rootRoute,
    sync,
  });
  const html = await (await app.handle(new Request("http://localhost:3000/"))).text();
  expect(html).toContain('{"path":"/_furin/sync","cursor":"42"}');
  expect(html).toContain("<main>From the loader</main>");
});

test("a cursor read that hangs gives up after two seconds and the page renders without it", async () => {
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("42"),
    beginMutation: () => Promise.reject(new Error("not used")),
    completeMutation: () => Promise.reject(new Error("not used")),
    currentCursor: () => new Promise<string>(() => undefined),
    readChanges: () => Promise.reject(new Error("not used")),
    renewMutation: () => Promise.reject(new Error("not used")),
    scope: "host-local",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .loader(() => ({ value: "board" }))
    .page(({ value }) => <main>{value}</main>);
  const { app } = await mountProductionApp({
    buildId: crypto.randomUUID(),
    pages: [{ pattern: "/", route: page }],
    root: rootRoute,
    sync: { adapter, notifier, principal: () => "alice" },
  });
  const html = await (await app.handle(new Request("http://localhost:3000/"))).text();
  expect(html).toContain("<main>board</main>");
  expect(html).toContain('{"path":"/_furin/sync"}');
}, 4000);

test("documents rendered while a cursor read hangs share that read instead of starting their own", async () => {
  let reads = 0;
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("42"),
    beginMutation: () => Promise.reject(new Error("not used")),
    completeMutation: () => Promise.reject(new Error("not used")),
    currentCursor: () => {
      reads += 1;
      return new Promise<string>(() => undefined);
    },
    readChanges: () => Promise.reject(new Error("not used")),
    renewMutation: () => Promise.reject(new Error("not used")),
    scope: "host-local",
  };
  const notifier: SyncNotifier = {
    publish: () => Promise.resolve(),
    subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
  };
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .loader(() => ({ value: "board" }))
    .page(({ value }) => <main>{value}</main>);
  const { app } = await mountProductionApp({
    buildId: crypto.randomUUID(),
    pages: [{ pattern: "/", route: page }],
    root: rootRoute,
    sync: { adapter, notifier, principal: () => "alice" },
  });
  const responses = await Promise.all(
    [1, 2, 3].map(() => app.handle(new Request("http://localhost:3000/")))
  );
  expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
  expect(reads).toBe(1);
}, 4000);
