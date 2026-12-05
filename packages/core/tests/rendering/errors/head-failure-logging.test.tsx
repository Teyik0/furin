import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  defineRootRoute,
  defineRoute,
  HeadContent,
  notFound,
  Scripts,
} from "../../../src/furin.ts";
import { setFurinEvlogOptions } from "../../../src/server/evlog.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { captureEvlogEvents } from "../../support/evlog-capture.ts";
import { mountProductionApp } from "../../support/production-app.ts";

let previousDevMode: boolean;
beforeEach(() => {
  previousDevMode = IS_DEV;
  __setDevMode(false);
});
afterEach(() => {
  __resetCompileContext();
  __setDevMode(previousDevMode);
});

const root = defineRootRoute()
  .config({ mode: "ssr" })
  .head(() => {
    throw new Error("root head broke");
  })
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  ));

test.each([
  { name: "a loader's notFound()", path: "/missing" },
  { name: "an unmatched URL", path: "/nowhere" },
])("a throwing root head() on the 404 of $name is logged", async ({ path }) => {
  const page = defineRoute("/missing")
    .config({ mode: "ssr" })
    .loader(() => notFound())
    .page(() => null);
  const { app, instance } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/missing", route: page }],
    root,
  });
  const capture = captureEvlogEvents();
  setFurinEvlogOptions(instance, { drain: capture.drain });
  const event = capture.next();

  const response = await app.handle(new Request(`http://localhost${path}`));
  await response.text();

  expect(response.status).toBe(404);
  expect(JSON.stringify(await event)).toContain("root head broke");
});

test("a throwing head() on a navigation data request is logged", async () => {
  const page = defineRoute("/about")
    .config({ mode: "ssr" })
    .page(() => null);
  const { app, instance } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/about", route: page }],
    root,
  });
  const capture = captureEvlogEvents();
  setFurinEvlogOptions(instance, { drain: capture.drain });
  const event = capture.next();

  const response = await app.handle(new Request("http://localhost/about?_furin=data"));
  await response.text();

  expect(response.status).toBe(200);
  expect(JSON.stringify(await event)).toContain("root head broke");
});
