import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { Elysia, t } from "elysia";
import { drizzleSyncAdapter } from "../../../src/server/sync/drizzle/index.ts";
import { furinSync } from "../../../src/server/sync/index.ts";
import { migrateSqliteSync } from "../../../src/server/sync/sqlite/index.ts";

function createSync() {
  const client = new Database(":memory:");
  migrateSqliteSync(client);
  const adapter = drizzleSyncAdapter({ db: drizzle({ client }), namespace: "settlement" });
  return { client, plugin: furinSync({ adapter, principal: () => "alice" }) };
}

function post(path: string): Request {
  return new Request(`http://localhost${path}`, {
    headers: { "idempotency-key": "same-mutation" },
    method: "POST",
  });
}

test("a replay returns the fields the response schema lets through", async () => {
  const app = new Elysia()
    .use(createSync().plugin)
    .post("/users", { response: t.Object({ id: t.String() }) }, () => {
      const user = { id: "u1", passwordHash: "PRIVATE" };
      return user;
    });

  expect(await (await app.handle(post("/users"))).json()).toEqual({ id: "u1" });
  expect(await (await app.handle(post("/users"))).json()).toEqual({ id: "u1" });
});

const mapError = () => new Response("mapped", { status: 422 });
const wrapValue = ({ responseValue }: { responseValue: unknown }) =>
  responseValue instanceof Response ? responseValue : { data: responseValue };

test("a failed mutation releases its key when the application answers the error first", async () => {
  let attempts = 0;
  const { client, plugin } = createSync();
  const app = new Elysia()
    .onError(mapError)
    .use(plugin)
    .post("/charge", () => {
      attempts += 1;
      throw new Error("declined");
    });

  expect((await app.handle(post("/charge"))).status).toBe(422);
  expect((await app.handle(post("/charge"))).status).toBe(422);
  expect(attempts).toBe(2);
  expect(client.query("select state from furin_sync_mutations").all()).toEqual([]);
});

test("a successful mutation completes when an application hook replaces its value first", async () => {
  let writes = 0;
  const { plugin } = createSync();
  const app = new Elysia()
    .onAfterHandle("global", wrapValue)
    .use(plugin)
    .post("/orders", () => {
      writes += 1;
      return { id: "o1" };
    });

  expect(await (await app.handle(post("/orders"))).json()).toEqual({ data: { id: "o1" } });
  const replay = await app.handle(post("/orders"));
  expect(replay.status).toBe(200);
  expect(writes).toBe(1);
});

test("a value only an application hook makes valid is sent once and never replayed raw", async () => {
  let writes = 0;
  const { plugin } = createSync();
  const app = new Elysia()
    .use(plugin)
    .onAfterHandle("global", wrapValue)
    .post("/orders", { response: t.Object({ data: t.Object({ id: t.String() }) }) }, () => {
      writes += 1;
      const order: unknown = { id: "o1", cost: "PRIVATE" };
      return order as { data: { id: string } };
    });

  expect(await (await app.handle(post("/orders"))).json()).toEqual({ data: { id: "o1" } });
  const replay = await app.handle(post("/orders"));
  expect(await replay.text()).not.toContain("PRIVATE");
  expect(writes).toBe(1);
});
