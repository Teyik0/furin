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
  expect(await replay.json()).toEqual({ data: { id: "o1" } });
  expect(writes).toBe(1);
});

test("a replay keeps the status, headers and body of the first response", async () => {
  const { plugin } = createSync();
  const app = new Elysia()
    .use(plugin)
    .post("/created", { response: { 201: t.Object({ at: t.Date() }) } }, ({ set, status }) => {
      set.headers["x-order"] = "o1";
      return status(201, { at: new Date(0) });
    });

  const read = async (path: string) => {
    const response = await app.handle(post(path));
    const { status, headers } = response;
    return [status, headers.get("x-order"), headers.get("content-type"), await response.text()];
  };
  const created = await read("/created");
  expect(created.slice(0, 2)).toEqual([201, "o1"]);
  expect(await read("/created")).toEqual(created);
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

test.each([true, false])(
  "an application hook receives what a mutation() handler returned (registered first: %p)",
  async (hookFirst) => {
    const { plugin } = createSync();
    const wrap = new Elysia().onAfterHandle("global", ({ responseValue }) => ({
      data: responseValue,
    }));
    const app = new Elysia()
      .use(hookFirst ? wrap : new Elysia())
      .use(plugin)
      .use(hookFirst ? new Elysia() : wrap)
      .post("/orders", ({ mutation }) => mutation(() => ({ id: "o1" })));

    expect(await (await app.handle(post("/orders"))).json()).toEqual({ data: { id: "o1" } });
    expect(await (await app.handle(post("/orders"))).json()).toEqual({ data: { id: "o1" } });
  }
);

test("invalidate() in a response hook throws in development: the mutation is recorded", async () => {
  const { plugin } = createSync();
  const messages: string[] = [];
  const app = new Elysia()
    .use(plugin)
    .onAfterHandle("global", ({ invalidate }) => {
      try {
        invalidate("/boards");
      } catch (error) {
        messages.push(String(error));
      }
    })
    .post("/orders", () => ({ id: "o1" }));

  expect((await app.handle(post("/orders"))).status).toBe(200);
  expect(messages).toEqual([expect.stringContaining("called after the mutation was recorded")]);
});

test("a replay keeps a value its schema encodes to a text", async () => {
  const { plugin } = createSync();
  const app = new Elysia()
    .use(plugin)
    .post("/plain", { response: t.Date() }, () => new Date(0))
    .post("/atomic", { response: t.Date() }, ({ mutation }) => mutation(() => new Date(0)));

  const read = async (path: string) => {
    const response = await app.handle(post(path));
    return [response.status, response.headers.get("content-type"), await response.text()];
  };
  const [plain, atomic] = [await read("/plain"), await read("/atomic")];
  expect(plain[0]).toBe(200);
  expect(atomic[0]).toBe(200);
  expect(await read("/plain")).toEqual(plain);
  expect(await read("/atomic")).toEqual(atomic);
});

test("a hook that wraps a mutation() value needs a schema for both shapes", async () => {
  const { plugin } = createSync();
  const Order = t.Object({ id: t.String() });
  const app = new Elysia()
    .use(plugin)
    .onAfterHandle("global", wrapValue)
    .post("/orders", { response: t.Union([Order, t.Object({ data: Order })]) }, ({ mutation }) =>
      mutation(() => ({ id: "o1" }))
    );

  expect(await (await app.handle(post("/orders"))).json()).toEqual({ data: { id: "o1" } });
  expect(await (await app.handle(post("/orders"))).json()).toEqual({ data: { id: "o1" } });
});
