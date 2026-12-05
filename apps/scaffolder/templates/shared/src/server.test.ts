import { expect, test } from "bun:test";
import app from "./server";

test("renders the home page and the not-found page", async () => {
  const home = await app.handle(new Request("http://localhost/"));
  expect(home.status).toBe(200);
  expect(await home.text()).toContain("<html");

  const missing = await app.handle(new Request("http://localhost/missing"));
  expect(missing.status).toBe(404);
  const missingHtml = await missing.text();
  expect(missingHtml).toContain("Page not found");
  expect(missingHtml).toContain("The page you are looking for does not exist.");
});
