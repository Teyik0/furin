import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { route as cityRoute } from "../src/app/weather/[city]/page.tsx";
import app from "../src/server.ts";

afterEach(() => {
  mock.restore();
});

// Open-Meteo geocoding finds no city.
function serveUnknownCity(): void {
  spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ results: [] }));
}

test("an unknown city renders the city page's not-found boundary inside the root layout", async () => {
  serveUnknownCity();

  const response = await app.handle(new Request("http://localhost/weather/atlantis"));

  expect(response.status).toBe(404);
  const html = await response.text();
  expect(html).toContain("City not found");
  expect(html).toContain("No forecast for &quot;atlantis&quot;.");
  expect(html).toContain('<main class="mx-auto');
});

test("the pending screen is declared for client navigations and never rendered by the server", async () => {
  expect(cityRoute.pending?.ms).toBe(200);
  serveUnknownCity();

  const response = await app.handle(new Request("http://localhost/weather/atlantis"));

  expect(await response.text()).not.toContain("Loading the forecast");
});
