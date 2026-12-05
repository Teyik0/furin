import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { type AnyElysia, Elysia } from "elysia";

const { furin } = await import("../../../src/furin.ts");
const { __clearInstanceRegistry } = await import("../../../src/server/instance.ts");
const { __setDevMode, IS_DEV } = await import("../../../src/server/runtime-env.ts");

const originalDevMode = IS_DEV;
let app: AnyElysia;

beforeAll(async () => {
  __setDevMode(true);
  app = new Elysia().use(
    await furin({
      pagesDir: join(import.meta.dir, "../../fixtures/pages/default"),
      style: "tanstack",
    })
  );
});

afterAll(() => {
  __clearInstanceRegistry();
  __setDevMode(originalDevMode);
});

// Bytes captured before layouts and the root could declare `head()`: an app
// whose heads live on pages only must keep rendering exactly these.
test("a page-only head renders the same document head as before", async () => {
  const html = await (await app.handle(new Request("http://localhost/ssg-page"))).text();

  expect(html.slice(html.indexOf("<head>"), html.indexOf("</head>") + 7)).toBe(
    '<head><meta charSet="utf-8" data-furin-head=""/><meta content="width=device-width, initial-scale=1.0" name="viewport"/><title>SSG Test Page</title><meta content="Test description" name="description"/><link href="/test.css" rel="stylesheet"/></head>'
  );
  expect(html).toContain(
    '<script data-furin-scripts="" id="__FURIN_HEAD__" type="application/json">{"links":[{"href":"/test.css","rel":"stylesheet"}],"meta":[{"title":"SSG Test Page"},{"content":"Test description","name":"description"}]}</script>'
  );
});

test("a page-only head sends the same navigation head as before", async () => {
  const body = await (
    await app.handle(new Request("http://localhost/ssg-page?_furin=data"))
  ).text();

  expect(body).toContain(
    '"__furinHead":{"links":[{"href":"/test.css","rel":"stylesheet"}],"meta":[{"title":"SSG Test Page"},{"content":"Test description","name":"description"}]},"__furinTitle":"SSG Test Page"}'
  );
});

test("a page without head still renders no route head", async () => {
  const html = await (await app.handle(new Request("http://localhost/ssr-page"))).text();
  const data = await (
    await app.handle(new Request("http://localhost/ssr-page?_furin=data"))
  ).text();

  expect(html.slice(html.indexOf("<head>"), html.indexOf("</head>") + 7)).toBe(
    '<head><meta charSet="utf-8" data-furin-head=""/><meta content="width=device-width, initial-scale=1.0" name="viewport"/></head>'
  );
  expect(html).toContain('id="__FURIN_HEAD__" type="application/json">{}</script>');
  expect(data).not.toContain("__furinHead");
  expect(data).not.toContain("__furinTitle");
});
