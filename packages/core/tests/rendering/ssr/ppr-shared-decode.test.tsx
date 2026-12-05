import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { createMemoryPageCache } from "../../../src/server/cache/page-cache.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { clearPprRouteCache } from "../../../src/server/render/ppr-route.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
// biome-ignore lint/performance/noNamespaceImport: spying on the module counts how often the public data is decoded.
import * as routeFrame from "../../../src/shared/route-frame.ts";
import { mountProductionApp } from "../../support/production-app.ts";

const originalDevMode = IS_DEV;
beforeAll(() => __setDevMode(false));
afterAll(() => __setDevMode(originalDevMode));
afterEach(() => {
  clearPprRouteCache();
  __resetCompileContext();
});

test("a shared page cache hit decodes the cached public data once", async () => {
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
  const page = defineRoute("/")
    .config({ mode: "isr", revalidate: 60 })
    .requestLoader(() => ({ user: "alice" }))
    .loader(() => ({ catalog: "Coffee" }))
    .page(({ catalog }) => <main>{catalog}</main>);
  const { app } = await mountProductionApp({
    buildId: "build-1",
    pageCache: createMemoryPageCache(),
    pages: [{ pattern: "/account", requestKeys: ["user"], route: page }],
    root,
  });
  await (await app.handle(new Request("http://localhost/account"))).text();

  const decode = spyOn(routeFrame, "parseRouteFrameLines");
  try {
    const response = await app.handle(new Request("http://localhost/account"));
    expect(await response.text()).toContain("Coffee");
    expect(decode).toHaveBeenCalledTimes(1);
  } finally {
    decode.mockRestore();
  }
});
