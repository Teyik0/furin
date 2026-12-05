import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AnyElysia } from "elysia";
import type { RouteStyle } from "../../../src/plugin/route-manifest.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { scanPages } from "../../../src/server/router/discovery.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

/** Route sources by role; each style places them under its own file names. */
const SOURCES = {
  root: `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .notFound(() => <p data-fallback="root-not-found">root not found</p>)
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body data-layout="root">{children}<Scripts /></body></html>
  ));`,
  shopLayout: `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/shop")
  .config({ mode: "ssr" })
  .error(({ error }) => <p data-fallback="shop-error">{error.message}</p>)
  .layout(({ children }) => <section data-layout="shop">{children}</section>);`,
  broken: `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/shop/broken/")
  .config({ mode: "ssr" })
  .loader(() => { throw new Error("broken page"); })
  .error(({ error }) => <p data-fallback="page-error">{error.message}</p>)
  .page(() => <p>unreachable</p>);`,
  plain: `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/shop/plain/")
  .config({ mode: "ssr" })
  .loader(() => { throw new Error("plain page"); })
  .page(() => <p>unreachable</p>);`,
  missing: `import { defineRoute, notFound } from "@teyik0/furin";
export const route = defineRoute("/shop/missing/")
  .config({ mode: "ssr" })
  .loader(() => notFound())
  .page(() => <p>unreachable</p>);`,
  slow: `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/shop/slow/")
  .config({ mode: "ssr" })
  .pending(() => <p>loading</p>, { ms: 200 })
  .page(() => <p data-page="slow">slow</p>);`,
  vaultLayout: `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/vault")
  .config({ mode: "ssr" })
  .loader(() => { throw new Error("vault layout"); })
  .error(({ error }) => <p data-fallback="vault-error">{error.message}</p>)
  .layout(({ children }) => <section data-layout="vault">{children}</section>);`,
  vaultIndex: `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/vault/")
  .config({ mode: "ssr" })
  .page(() => <p>vault</p>);`,
};

const FILES: { [Style in RouteStyle]: { [path: string]: string } } = {
  nextjs: {
    "layout.tsx": SOURCES.root,
    "shop/layout.tsx": SOURCES.shopLayout,
    "shop/broken/page.tsx": SOURCES.broken,
    "shop/plain/page.tsx": SOURCES.plain,
    "shop/missing/page.tsx": SOURCES.missing,
    "shop/slow/page.tsx": SOURCES.slow,
    "vault/layout.tsx": SOURCES.vaultLayout,
    "vault/page.tsx": SOURCES.vaultIndex,
  },
  tanstack: {
    "__root.tsx": SOURCES.root,
    "shop/route.tsx": SOURCES.shopLayout,
    "shop/broken/index.tsx": SOURCES.broken,
    "shop/plain/index.tsx": SOURCES.plain,
    "shop/missing/index.tsx": SOURCES.missing,
    "shop/slow/index.tsx": SOURCES.slow,
    "vault/route.tsx": SOURCES.vaultLayout,
    "vault/index.tsx": SOURCES.vaultIndex,
  },
};

describe.each(["nextjs", "tanstack"] as const)("%s style", (style) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    __setDevMode(false);
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, `${style}-boundaries-`));
    for (const [path, source] of Object.entries(FILES[style])) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    ({ app } = await mountProductionPages({ pagesDir, prefix: "", style }, ""));
  });

  afterAll(() => {
    __resetCompileContext();
    __setDevMode(originalDevMode);
    // beforeAll may have failed before assigning it.
    if (typeof pagesDir === "string") {
      rmSync(pagesDir, { force: true, recursive: true });
    }
  });

  async function render(path: string): Promise<{ html: string; status: number }> {
    const response = await app.handle(new Request(`http://localhost${path}`));
    return { html: await response.text(), status: response.status };
  }

  test("a page's .error() renders inside its parent layout", async () => {
    const { html, status } = await render("/shop/broken");
    expect(status).toBe(500);
    expect(html).toContain('data-fallback="page-error"');
    expect(html).toContain('data-layout="shop"');
  });

  test("a layout's .error() catches a child failure in place of the layout", async () => {
    const { html, status } = await render("/shop/plain");
    expect(status).toBe(500);
    expect(html).toContain('data-fallback="shop-error"');
    expect(html).not.toContain('data-layout="shop"');
    expect(html).toContain('data-layout="root"');
  });

  test("a layout's .error() catches the layout's own failure", async () => {
    const { html, status } = await render("/vault");
    expect(status).toBe(500);
    expect(html).toContain('data-fallback="vault-error"');
    expect(html).not.toContain('data-layout="vault"');
    expect(html).toContain('data-layout="root"');
  });

  test("notFound() bubbles to the root's .notFound()", async () => {
    const { html, status } = await render("/shop/missing");
    expect(status).toBe(404);
    expect(html).toContain('data-fallback="root-not-found"');
  });

  test("an unmatched URL renders the root's .notFound()", async () => {
    const { html, status } = await render("/nowhere");
    expect(status).toBe(404);
    expect(html).toContain('data-fallback="root-not-found"');
  });

  test.each([false, true])(
    "discovery places route boundaries by chain depth (dev=%p)",
    async (dev) => {
      __setDevMode(dev);
      try {
        const { root, routes } = await scanPages({ pagesDir, prefix: "", style });
        const boundaries = (pattern: string) =>
          routes
            .find((route) => route.pattern === pattern)
            ?.segmentBoundaries.map(({ depth, error, notFound }) => ({
              depth,
              error: error !== undefined,
              notFound: notFound !== undefined,
            }));
        expect(root.notFound).toBeDefined();
        // Root boundary at 0, shop layout (chain index 1) at 0, the page inside shop at 1.
        expect(boundaries("/shop/broken")).toEqual([
          { depth: 0, error: false, notFound: true },
          { depth: 0, error: true, notFound: false },
          { depth: 1, error: true, notFound: false },
        ]);
      } finally {
        __setDevMode(false);
      }
    }
  );

  test("a page's .pending() never renders on the server", async () => {
    const { html, status } = await render("/shop/slow");
    expect(status).toBe(200);
    expect(html).toContain('data-page="slow"');
    expect(html).not.toContain("loading");
  });

  test.each([false, true])(
    "discovery records a route's .pending() at its boundary depth (dev=%p)",
    async (dev) => {
      __setDevMode(dev);
      try {
        const { routes } = await scanPages({ pagesDir, prefix: "", style });
        const slow = routes.find((route) => route.pattern === "/shop/slow");
        expect(
          slow?.segmentBoundaries
            .filter((boundary) => boundary.pendingPath !== undefined)
            .map(({ depth, pendingPath }) => ({ depth, pendingPath }))
        ).toEqual([{ depth: 1, pendingPath: slow?.path }]);
      } finally {
        __setDevMode(false);
      }
    }
  );
});
