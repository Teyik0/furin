import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AnyElysia, Elysia } from "elysia";
import { furin } from "../../../src/furin.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`,
  "missing.tsx": `import { defineRoute, notFound } from "@teyik0/furin";
export const route = defineRoute("/missing")
  .config({ mode: "ssr" })
  .loader(() => notFound())
  .page(() => <p>never</p>);`,
  "handled.tsx": `import { defineRoute, notFound } from "@teyik0/furin";
export const route = defineRoute("/handled")
  .config({ mode: "ssr" })
  .loader(() => notFound())
  .notFound(() => <p data-fallback="handled">handled</p>)
  .page(() => <p>never</p>);`,
};

async function warningsFor(app: AnyElysia, paths: readonly string[]): Promise<string[]> {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    for (const path of paths) {
      // biome-ignore lint/performance/noAwaitInLoops: requests run in order to count warnings per request
      const response = await app.handle(new Request(`http://localhost${path}`));
      // Navigation data carries the not-found payload with 200.
      expect(response.status).toBe(path.includes("_furin=data") ? 200 : 404);
    }
    return warn.mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.includes("notFound"));
  } finally {
    warn.mockRestore();
  }
}

describe.each(["development", "production"] as const)("%s", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "not-found-warning-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    if (mode === "development") {
      __setDevMode(true);
      app = new Elysia().use(await furin({ pagesDir, style: "tanstack" }));
    } else {
      __setDevMode(false);
      ({ app } = await mountProductionPages({ pagesDir, prefix: "", style: "tanstack" }, "test"));
    }
  });

  afterAll(() => {
    __resetCompileContext();
    __clearInstanceRegistry();
    __setDevMode(originalDevMode);
    if (typeof pagesDir === "string") {
      rmSync(pagesDir, { force: true, recursive: true });
    }
  });

  test("notFound() without a boundary warns once per route, in development only", async () => {
    const warnings = await warningsFor(app, ["/missing", "/missing", "/missing?_furin=data"]);

    if (mode === "production") {
      expect(warnings).toEqual([]);
      return;
    }
    expect(warnings).toHaveLength(1);
    // Route source paths are posix on every platform.
    expect(warnings[0]).toContain(join(pagesDir, "missing.tsx").replaceAll("\\", "/"));
    expect(warnings[0]).toContain(".notFound(");
    expect(warnings[0]).toContain(join(pagesDir, "__root.tsx").replaceAll("\\", "/"));
  });

  test("notFound() under a .notFound() boundary does not warn", async () => {
    expect(await warningsFor(app, ["/handled"])).toEqual([]);
  });
});
