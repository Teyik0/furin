import { afterAll, expect, test } from "bun:test";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import type { FurinSyncOption } from "../../../src/server/sync/config.ts";
import { mountProductionApp } from "../../support/production-app.ts";

const previousDevMode = IS_DEV;
__setDevMode(false);
afterAll(() => {
  __resetCompileContext();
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

/** A Furin app with no database: it only knows where the API serves Sync. */
async function dashboard(sync: FurinSyncOption) {
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .page(() => <main>dashboard</main>);
  const { app } = await mountProductionApp({
    buildId: crypto.randomUUID(),
    pages: [{ pattern: "/", route: page }],
    root: rootRoute,
    sync,
  });
  return (path: string, init?: RequestInit) =>
    app.handle(new Request(`http://localhost:3000${path}`, init));
}

test("a remote-sync app points browsers at the API and serves no sync endpoint itself", async () => {
  const request = await dashboard({ remote: "/api/_furin/sync" });

  const html = await (await request("/")).text();
  expect(html).toContain(
    '<script id="__FURIN_SYNC__" type="application/json">{"url":"/api/_furin/sync"}</script>'
  );
  expect(html).toContain('src="/_furin/events/client.js"');

  const client = await request("/_furin/events/client.js");
  expect(client.status).toBe(200);
  expect(await client.text()).toContain('"url":"/api/_furin/sync/events"');

  expect((await request("/_furin/events", { method: "HEAD" })).status).toBe(404);
  expect((await request("/_furin/sync/changes?after=0")).status).toBe(404);
});
