import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AnyElysia, Elysia } from "elysia";
import { furin } from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

declare global {
  var __dynamicParamsCalls: number;
}

const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssg" })
  .notFound(() => <p data-fallback="root-not-found">root not found</p>)
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`,
  "blog/$slug.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/blog/$slug")
  .config({ dynamicParams: false, mode: "ssg", params: t.Object({ slug: t.String() }) })
  .staticParams(() => {
    globalThis.__dynamicParamsCalls += 1;
    return [{ slug: "hello" }];
  })
  .loader(({ params }) => ({ slug: params.slug }))
  .page(({ slug }) => <p data-page="post">{slug}</p>);`,
};

describe.each(["development", "production"] as const)("%s", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    globalThis.__dynamicParamsCalls = 0;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "dynamic-params-"));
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
    __resetCacheState();
    __resetCompileContext();
    __clearInstanceRegistry();
    __setDevMode(originalDevMode);
    if (typeof pagesDir === "string") {
      rmSync(pagesDir, { force: true, recursive: true });
    }
  });

  test("an unknown slug renders the nearest not-found boundary with 404", async () => {
    const unknown = await app.handle(new Request("http://localhost/blog/random"));
    const known = await app.handle(new Request("http://localhost/blog/hello"));

    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toContain('data-fallback="root-not-found"');
    expect(known.status).toBe(200);
    expect(await known.text()).toContain('data-page="post"');
  });

  test("staticParams() runs per request in development and once in production", async () => {
    const before = globalThis.__dynamicParamsCalls;
    await app.handle(new Request("http://localhost/blog/random"));
    await app.handle(new Request("http://localhost/blog/other"));

    const calls = globalThis.__dynamicParamsCalls - before;
    expect(calls).toBe(mode === "development" ? 2 : 0);
  });
});
