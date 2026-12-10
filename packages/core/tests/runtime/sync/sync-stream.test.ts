import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { furinSync, furinSyncStream } from "../../../src/server/sync/index.ts";
import { migrateSqliteSync, sqliteSyncAdapter } from "../../../src/server/sync/sqlite/index.ts";
import { closeSyncCursorStates } from "../../../src/server/sync/stream.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    // biome-ignore lint/performance/noAwaitInLoops: release state before the database closes.
    await close();
  }
});

/** An API that owns the database: the Furin app never sees this adapter. */
function api(origins?: readonly string[]) {
  const database = new Database(":memory:");
  migrateSqliteSync(database);
  const sync = {
    adapter: sqliteSyncAdapter({ database, namespace: "remote-stream" }),
    principal: (context: { request: Request }) =>
      context.request.headers.get("cookie") === "session=alice" ? "alice" : "",
  };
  let value = 0;
  const app = new Elysia()
    .use(furinSync(sync))
    .use(furinSyncStream(sync, origins ? { origins } : undefined))
    .get("/state", () => ({ value }))
    .post("/state", () => {
      value += 1;
      return { value };
    });
  cleanup.push(async () => {
    await closeSyncCursorStates();
    database.close();
  });
  const request = (path: string, init?: RequestInit) =>
    app.handle(new Request(`http://api.test${path}`, init));
  return { app, request };
}

const alice = { cookie: "session=alice" };

async function firstEvent(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Expected an event stream");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!buffer.includes("data: ")) {
      // biome-ignore lint/performance/noAwaitInLoops: an SSE frame arrives in sequential chunks.
      const { done, value } = await reader.read();
      if (done) {
        throw new Error("The stream closed before its first event");
      }
      buffer += decoder.decode(value);
    }
    const line = buffer.slice(buffer.indexOf("data: ") + 6).split("\n")[0] ?? "";
    return JSON.parse(line);
  } finally {
    await reader.cancel();
  }
}

test("an API streams its sync cursor and serves its changes without a Furin app", async () => {
  const { request } = api();
  await request("/state", { method: "POST", headers: alice });

  const head = await request("/_furin/sync/events", { method: "HEAD", headers: alice });
  expect(head.status).toBe(200);

  const events = await request("/_furin/sync/events", { headers: alice });
  expect(events.headers.get("content-type")).toStartWith("text/event-stream");
  expect(await firstEvent(events)).toEqual({ channel: "sync", data: { cursor: "1" }, version: 1 });

  const changes = await request("/_furin/sync/changes?after=0", { headers: alice });
  expect(changes.status).toBe(200);
  const page = (await changes.json()) as { changes: unknown[]; cursor: string };
  expect(page.cursor).toBe("1");
  expect(page.changes).toHaveLength(1);
});

test("an unauthenticated principal receives 401 from every sync endpoint", async () => {
  const { request } = api();
  for (const [path, method] of [
    ["/_furin/sync/events", "HEAD"],
    ["/_furin/sync/events", "GET"],
    ["/_furin/sync/changes?after=0", "GET"],
  ] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: each endpoint is checked independently.
    const response = await request(path, { method });
    expect(response.status).toBe(401);
  }
});

test("a cross-origin app is refused unless the API lists its origin", async () => {
  const { request } = api();
  const origin = { origin: "https://dashboard.test" };
  const headers = { ...alice, ...origin };
  expect((await request("/_furin/sync/events", { method: "HEAD", headers })).status).toBe(403);
  expect((await request("/_furin/sync/events", { headers })).status).toBe(403);
  expect((await request("/_furin/sync/changes?after=0", { headers })).status).toBe(403);
  // Same-origin pages and a same-origin proxy (no Origin header) are accepted.
  const sameOrigin = { ...alice, origin: "http://api.test" };
  expect(
    (await request("/_furin/sync/events", { method: "HEAD", headers: sameOrigin })).status
  ).toBe(200);
  expect((await request("/_furin/sync/events", { method: "HEAD", headers: alice })).status).toBe(
    200
  );
});

test("a listed origin reads sync responses with credentials, refusals included", async () => {
  const { request } = api(["https://dashboard.test"]);
  const origin = { origin: "https://dashboard.test" };
  const corsHeaders = (response: Response) => ({
    credentials: response.headers.get("access-control-allow-credentials"),
    expose: response.headers.get("access-control-expose-headers"),
    origin: response.headers.get("access-control-allow-origin"),
    vary: response.headers.get("vary"),
  });

  const changes = await request("/_furin/sync/changes?after=0", {
    headers: { ...alice, ...origin },
  });
  expect(changes.status).toBe(200);
  expect(corsHeaders(changes)).toEqual({
    credentials: "true",
    expose: "x-furin-sync-session",
    origin: "https://dashboard.test",
    vary: "origin",
  });
  const refused = await request("/_furin/sync/events", { method: "HEAD", headers: origin });
  expect(refused.status).toBe(401);
  expect(corsHeaders(refused).origin).toBe("https://dashboard.test");
  expect(
    (await request("/_furin/sync/events", { headers: { origin: "https://evil.test" } })).status
  ).toBe(403);
});

test("the sync event stream outlives Bun's default idle timeout", async () => {
  const { app } = api();
  // Bun.serve's default idleTimeout (10 s) resets a silent stream; the client sees it by ~12 s.
  const server = Bun.serve({ fetch: (request) => app.handle(request), port: 0 });
  cleanup.push(() => server.stop(true));
  const response = await fetch(new URL("/_furin/sync/events", server.url), { headers: alice });
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Expected an event stream");
  }
  const closedBy = Date.now() + 14_000;
  let ended = false;
  while (!ended && Date.now() < closedBy) {
    // biome-ignore lint/performance/noAwaitInLoops: an SSE stream arrives in sequential chunks.
    const chunk = await Promise.race([
      reader.read().catch(() => ({ done: true })),
      Bun.sleep(closedBy - Date.now()).then(() => undefined),
    ]);
    ended = chunk?.done === true;
  }
  await reader.cancel().catch(() => undefined);
  expect(ended).toBe(false);
}, 25_000);
