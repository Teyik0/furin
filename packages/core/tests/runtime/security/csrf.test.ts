import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { Elysia, t } from "elysia";
import { furinCsrf, furinInvalidate } from "../../../src/furin.ts";
import type { FurinSyncOptions } from "../../../src/server/sync/config.ts";
import { furinSync } from "../../../src/server/sync/plugin.ts";
import { sqliteSync } from "../../helpers/sqlite-sync.ts";

const databases: Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function formPost(headers: HeadersInit): Request {
  return new Request("http://app.example.com/api/posts", {
    body: "title=pwned",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...Object.fromEntries(new Headers(headers)),
    },
    method: "POST",
  });
}

function invalidateApp(options?: Parameters<typeof furinInvalidate>[0]) {
  const runs: string[] = [];
  const app = new Elysia({ prefix: "/api/posts" })
    .use(furinInvalidate(options))
    .post("/", { body: t.Object({ title: t.String() }) }, ({ body, invalidate }) => {
      runs.push(body.title);
      invalidate("/posts");
      return { created: body.title };
    });
  return { app, runs };
}

test("furinInvalidate() refuses a cross-site form post before its handler runs", async () => {
  const { app, runs } = invalidateApp();
  const response = await app.handle(
    formPost({
      origin: "https://evil.test",
      "sec-fetch-site": "cross-site",
      cookie: "session=victim",
    })
  );
  expect(response.status).toBe(403);
  expect(runs).toEqual([]);
});

test("furinInvalidate() keeps same-origin, proxied, allowed and non-browser posts working", async () => {
  const { app, runs } = invalidateApp({ csrf: { allowedOrigins: ["https://admin.example.com"] } });
  const accepted: HeadersInit[] = [
    { "sec-fetch-site": "same-origin" },
    { host: "app.example.com", origin: "https://app.example.com" },
    { origin: "https://admin.example.com", "sec-fetch-site": "same-site" },
    {},
  ];
  const statuses = await Promise.all(
    accepted.map(async (headers) => (await app.handle(formPost(headers))).status)
  );
  expect(statuses).toEqual([200, 200, 200, 200]);
  expect(runs).toHaveLength(4);
  const refused = await app.handle(formPost({ "sec-fetch-site": "cross-site" }));
  expect(refused.status).toBe(403);
});

test("furinInvalidate() trusts the browser's Sec-Fetch-Site over a matching host", async () => {
  const { app, runs } = invalidateApp(undefined);
  const refused: HeadersInit[] = [
    // An http: page of the same host posting to the https: app.
    { origin: "http://app.example.com", "sec-fetch-site": "same-site" },
    // A cross-site page that names its own host in a header the app's CORS let through.
    {
      origin: "https://evil.test",
      "sec-fetch-site": "cross-site",
      "x-forwarded-host": "evil.test",
    },
  ];
  const statuses = await Promise.all(
    refused.map(async (headers) => (await app.handle(formPost(headers))).status)
  );
  expect(statuses).toEqual([403, 403]);
  expect(runs).toEqual([]);
});

test("furinInvalidate({ csrf: false }) opts out and furinCsrf() guards plain routes", async () => {
  const { app, runs } = invalidateApp({ csrf: false });
  expect((await app.handle(formPost({ origin: "https://evil.test" }))).status).toBe(200);
  expect(runs).toEqual(["pwned"]);
  const plain = new Elysia()
    .use(furinCsrf({ filter: (request) => !request.url.endsWith("/webhook") }))
    .get("/api/posts", () => "list")
    .post("/api/posts", () => "created")
    .post("/webhook", () => "received");
  const cross = { origin: "https://evil.test" };
  const post = (path: string) =>
    plain.handle(new Request(`http://app.example.com${path}`, { headers: cross, method: "POST" }));
  expect((await post("/api/posts")).status).toBe(403);
  expect((await post("/webhook")).status).toBe(200);
  expect(
    (await plain.handle(new Request("http://app.example.com/api/posts", { headers: cross }))).status
  ).toBe(200);
});

test("furinSync() refuses cross-site mutations unless the origin is allowed or the check is off", async () => {
  const runs: string[] = [];
  const routes = (csrf: FurinSyncOptions["csrf"]) => {
    const { database, sync } = sqliteSync(`csrf-${String(csrf)}`, undefined);
    databases.push(database);
    return new Elysia()
      .use(furinSync({ ...sync, csrf }))
      .post("/api/posts", { body: t.Object({ title: t.String() }) }, ({ body }) => {
        runs.push(body.title);
        return { created: body.title };
      });
  };
  const cross = { origin: "https://app.example.net", "sec-fetch-site": "cross-site" };
  const protectedApp = routes(undefined);
  expect((await protectedApp.handle(formPost(cross))).status).toBe(403);
  expect(runs).toEqual([]);
  const remoteApp = routes({ allowedOrigins: ["https://app.example.net"] });
  expect((await remoteApp.handle(formPost(cross))).status).toBe(200);
  expect((await routes(false).handle(formPost(cross))).status).toBe(200);
  expect(runs).toEqual(["pwned", "pwned"]);
});
