import { expect, test } from "bun:test";
import { type Context, Elysia, t } from "elysia";
import {
  elysiaConfig,
  elysiaContextClass,
  elysiaModels,
  elysiaOwnRouteCount,
  setElysiaServeOptions,
  wrapMutationHandlers,
} from "../../src/server/elysia-internals.ts";

// Canary: Furin reaches into these Elysia private members only through elysia-internals.ts.
// When an Elysia upgrade changes their shape, this test fails before Sync breaks at runtime.

test("Elysia config, models and own routes keep the shape Furin reads", () => {
  const app = new Elysia({ name: "canary", strictPath: true })
    .model({ Post: t.Object({ title: t.String() }) })
    .get("/", () => "home");
  expect(elysiaConfig(app)).toMatchObject({ name: "canary", strictPath: true });
  expect(Object.keys(elysiaModels(app) ?? {})).toEqual(["Post"]);
  expect(elysiaOwnRouteCount(app)).toBe(1);
  setElysiaServeOptions(app, { port: 4321 });
  expect(elysiaConfig(app)).toMatchObject({ name: "canary", serve: { port: 4321 } });
});

test("a decorated Elysia app owns the Context class of its requests", async () => {
  const seen: object[] = [];
  const first = new Elysia()
    .decorate("first", true)
    .get("/", (context: Context) => seen.push(context.constructor));
  const second = new Elysia().decorate("second", true).get("/", () => "second");
  await first.handle(new Request("http://localhost/"));
  expect(seen).toEqual([elysiaContextClass(first)]);
  expect(elysiaContextClass(first)).toBe(elysiaContextClass(first));
  expect(elysiaContextClass(first)).not.toBe(elysiaContextClass(second));
});

test("mutation handlers are wrapped after hooks on static, dynamic and mounted routes only", async () => {
  const calls: string[] = [];
  const app = new Elysia()
    .onBeforeHandle(({ request }) => {
      calls.push(`hook ${request.method} ${new URL(request.url).pathname}`);
    })
    .get("/items", () => "list")
    .post("/items", () => "created")
    .patch("/items/:id", ({ params }) => `updated ${params.id}`)
    .mount("/raw", (request) => new Response(`raw ${request.method}`));
  wrapMutationHandlers(app as unknown as Elysia, (handle) => (context) => {
    calls.push(`wrap ${context.request.method} ${context.path}`);
    return typeof handle === "function" ? handle(context) : handle;
  });
  const body = async (method: string, path: string) =>
    (await app.handle(new Request(`http://localhost${path}`, { method }))).text();
  expect(await body("GET", "/items")).toBe("list");
  expect(await body("POST", "/items")).toBe("created");
  expect(await body("PATCH", "/items/7")).toBe("updated 7");
  expect(await body("POST", "/raw/x")).toBe("raw POST");
  expect(calls).toEqual([
    "hook GET /items",
    "hook POST /items",
    "wrap POST /items",
    "hook PATCH /items/7",
    "wrap PATCH /items/7",
    "hook POST /raw/x",
  ]);
});
