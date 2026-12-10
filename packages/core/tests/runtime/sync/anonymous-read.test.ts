import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { furinSync } from "../../../src/server/sync/plugin.ts";
import { sqliteSync } from "../../helpers/sqlite-sync.ts";

const databases: Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

test("a signed-out read under furinSync is a public live query, without a session", async () => {
  const { database, sync } = sqliteSync("anonymous-read", undefined);
  databases.push(database);
  let handlerRuns = 0;
  const app = new Elysia()
    .use(
      furinSync({
        ...sync,
        principal: ({ request }) => {
          const user = request.headers.get("authorization");
          if (user === null) {
            throw new Error("Unauthorized");
          }
          return user;
        },
      })
    )
    .get("/public/posts", () => {
      handlerRuns += 1;
      return [{ title: "hello" }];
    });
  const anonymous = await app.handle(new Request("http://localhost/public/posts"));
  expect(anonymous.status).toBe(200);
  const publicRead = JSON.parse(anonymous.headers.get("x-furin-query") ?? "null");
  expect(publicRead).toMatchObject({ id: "/public/posts", scope: {} });
  expect(publicRead).not.toHaveProperty("session");
  const signedIn = await app.handle(
    new Request("http://localhost/public/posts", { headers: { authorization: "alice" } })
  );
  const privateRead = JSON.parse(signedIn.headers.get("x-furin-query") ?? "null");
  expect(privateRead.session).toBeString();
  expect(privateRead.tokens).toEqual(publicRead.tokens);
  expect(handlerRuns).toBe(2);
});
