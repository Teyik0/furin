import { expect, test } from "bun:test";
import app from "../src/server";

test("an unknown URL renders the app's not-found page inside the root layout", async () => {
  const response = await app.handle(new Request("http://localhost/no-such-page"));

  expect(response.status).toBe(404);
  const html = await response.text();
  expect(html).toContain("Page not found");
  expect(html).toContain('href="/"');
});

test("a loader's notFound() message reaches the root not-found page", async () => {
  const response = await app.handle(new Request("http://localhost/board/missing-board"));

  expect(response.status).toBe(404);
  const html = await response.text();
  expect(html).toContain("Page not found");
  expect(html).toContain("Board not found");
});
