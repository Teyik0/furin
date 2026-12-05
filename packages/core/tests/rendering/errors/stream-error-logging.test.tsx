import { afterEach, beforeEach, expect, test } from "bun:test";
import { Suspense, use } from "react";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { setFurinEvlogOptions } from "../../../src/server/evlog.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { computeErrorDigest } from "../../../src/shared/digest.ts";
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

test("an error streamed after the shell is logged and its digest reaches the client", async () => {
  const failure = new Error("db down");
  const failed = Promise.reject(failure);
  failed.catch(() => undefined);
  function Stats(): string {
    return use(failed);
  }
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .page(() => (
      <Suspense fallback={<p>Loading</p>}>
        <Stats />
      </Suspense>
    ));
  const { app, instance } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/stats", route: page }],
    root,
  });
  const capture = captureEvlogEvents();
  setFurinEvlogOptions(instance, { drain: capture.drain });
  const event = capture.next();

  const response = await app.handle(new Request("http://localhost/stats"));
  const html = await response.text();

  expect(html).toContain(computeErrorDigest(failure));
  const logged = await event;
  expect(logged.error).toMatchObject({ message: "db down" });
  expect(logged.furin).toMatchObject({ digest: computeErrorDigest(failure) });
});
