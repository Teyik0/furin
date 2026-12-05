import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

// The `test` script builds it first: furin build --target bun --output app
const bundle = join(import.meta.dir, "../.furin/build/bun/app.js");
const { default: app } = (await import(bundle)) as {
  default: { handle: (request: Request) => Promise<Response> };
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a failing forecast API renders the city page's error boundary with a safe message", async () => {
  globalThis.fetch = ((input: string | URL | Request) =>
    Promise.resolve(
      String(input).includes("geocoding-api")
        ? Response.json({
            results: [{ country: "France", latitude: 12.5, longitude: 7.25, name: "Stormville" }],
          })
        : new Response("upstream down", { status: 503 })
    )) as typeof fetch;

  const response = await app.handle(new Request("http://localhost/weather/stormville"));

  expect(response.status).toBe(500);
  const html = await response.text();
  expect(html).toContain("Forecast unavailable");
  expect(html).toContain("Something went wrong");
  expect(html).not.toContain("Weather API error (503)");
  expect(html).toContain('<main class="mx-auto');
});
