import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Elysia } from "elysia";
import { furin } from "../../../src/furin.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { scanPages } from "../../../src/server/router/discovery.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

const ROOT = `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`;
const LAYOUT = `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/org/$org")
  .config({ mode: "ssr", params: t.Object({ org: t.Numeric() }) })
  .layout(({ children }) => <section>{children}</section>);`;
const page = (org: string) => `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/org/$org/p/$slug")
  .config({ mode: "ssr", params: t.Object({ org: ${org}, slug: t.String() }) })
  .page(({ params }) => <p data-org={typeof params.org}>{params.slug}</p>);`;

function writePages(org: string): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  const pagesDir = mkdtempSync(join(TMP_ROOT, "layout-params-"));
  const files = {
    "__root.tsx": ROOT,
    "org/$org/route.tsx": LAYOUT,
    "org/$org/p/$slug.tsx": page(org),
  };
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
    writeFileSync(join(pagesDir, path), source);
  }
  return pagesDir;
}

// A layout and its page validating one path param differently would leave
// production (the layout's value) and development and types (the page's)
// disagreeing: the page must declare it as its layouts do.
describe("a page param declared differently by a layout", () => {
  let originalDevMode: boolean;
  const dirs: string[] = [];

  beforeAll(() => {
    originalDevMode = IS_DEV;
  });
  afterEach(() => {
    __resetCompileContext();
    __clearInstanceRegistry();
  });
  afterAll(() => {
    __setDevMode(originalDevMode);
    for (const dir of dirs) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test("is rejected when routes are scanned for a build", async () => {
    __setDevMode(false);
    const conflicting = writePages("t.String()");
    const matching = writePages("t.Numeric()");
    dirs.push(conflicting, matching);
    await expect(
      scanPages({ pagesDir: conflicting, prefix: "", style: "tanstack" })
    ).rejects.toThrow('"org"');
    await expect(
      scanPages({ pagesDir: matching, prefix: "", style: "tanstack" })
    ).resolves.toBeDefined();
  });

  test("fails the page request in development", async () => {
    __setDevMode(true);
    const conflicting = writePages("t.String()");
    dirs.push(conflicting);
    const app = new Elysia().use(await furin({ pagesDir: conflicting, style: "tanstack" }));
    const response = await app.handle(new Request("http://localhost/org/42/p/hello"));
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("differently from");
  });
});
