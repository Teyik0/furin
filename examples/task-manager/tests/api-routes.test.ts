import { expect, test } from "bun:test";
import { treaty } from "@elysia/eden";
import app from "../src/server";

test("the boards API answers in-process through app.handle()", async () => {
  const response = await app.handle(new Request("http://localhost/api/boards"));

  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toContainEqual(expect.objectContaining({ name: "Project Alpha" }));
});

test("an in-process Eden client calls the same routes with typed responses", async () => {
  const api = treaty(app);

  const { data, error } = await api.api.boards.get();

  expect(error).toBeNull();
  expect(data?.map((board) => board.name)).toContain("Project Alpha");
});

test("a cross-site POST is refused before the mutation runs", async () => {
  const response = await app.handle(
    new Request("http://localhost/api/boards", {
      body: JSON.stringify({ name: "Forged board" }),
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
      method: "POST",
    })
  );

  expect(response.status).toBe(403);
  const { data } = await treaty(app).api.boards.get();
  expect(data?.map((board) => board.name)).not.toContain("Forged board");
});
