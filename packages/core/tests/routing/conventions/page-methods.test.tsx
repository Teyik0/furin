import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
  .notFound(() => <p data-fallback="root-not-found">root not found</p>)
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body data-layout="root">{children}<Scripts /></body></html>
  ));`,
  "index.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/")
  .config({ mode: "ssg" })
  .page(() => <p data-page="home">home</p>);`,
  "live.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/live")
  .config({ mode: "ssr" })
  .page(() => <p data-page="live">live</p>);`,
  "items/$id.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/items/$id")
  .config({ mode: "ssr", params: t.Object({ id: t.String() }) })
  .page(({ params }) => <p data-page="item">{params.id}</p>);`,
  "docs/route.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/docs")
  .config({ mode: "ssr" })
  .layout(({ children }) => <section data-layout="docs">{children}</section>);`,
  "docs/$.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/docs/$")
  .config({ mode: "ssr", params: t.Object({ _splat: t.String() }) })
  .page(({ params }) => <p data-page="docs">{params._splat}</p>);`,
};

describe.each(["development", "production"] as const)("%s", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let guarded: string[];
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "page-methods-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    guarded = [];
    const guard = new Elysia().onBeforeHandle("global", ({ request }) => {
      guarded.push(`${request.method} ${new URL(request.url).pathname}`);
    });
    if (mode === "development") {
      __setDevMode(true);
      app = new Elysia().use(guard).use(await furin({ pagesDir, style: "tanstack" }));
    } else {
      __setDevMode(false);
      const mounted = await mountProductionPages({ pagesDir, prefix: "", style: "tanstack" }, "");
      app = new Elysia().use(guard).use(mounted.app);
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

  test.each(["/", "/live", "/items/abc", "/docs/a/b"])(
    // Bun's server drops a HEAD response's body; app.handle keeps it.
    "HEAD %s answers with the GET status and headers",
    async (path) => {
      const get = await app.handle(new Request(`http://localhost${path}`));
      const head = await app.handle(new Request(`http://localhost${path}`, { method: "HEAD" }));
      expect(get.status).toBe(200);
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
      expect(head.headers.get("cache-control")).toBe(get.headers.get("cache-control"));
    }
  );

  test("HEAD on an unknown URL answers 404", async () => {
    const head = await app.handle(new Request("http://localhost/nowhere", { method: "HEAD" }));
    expect(head.status).toBe(404);
  });

  test("a nested catch-all page runs its parent's hooks", async () => {
    guarded.length = 0;
    const response = await app.handle(new Request("http://localhost/docs/a/b"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('data-page="docs"');
    expect(guarded).toEqual(["GET /docs/a/b"]);
  });
});

describe("a prefixed mount's root catch-all page", () => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    __setDevMode(false);
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "page-methods-splat-"));
    writeFileSync(join(pagesDir, "__root.tsx"), FILES["__root.tsx"] as string);
    writeFileSync(
      join(pagesDir, "$.tsx"),
      `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/admin/$")
  .config({ mode: "ssr", params: t.Object({ _splat: t.String() }) })
  .page(({ params }) => <p data-page="splat">{params._splat}</p>);`
    );
    ({ app } = await mountProductionPages({ pagesDir, prefix: "/admin", style: "tanstack" }, ""));
  });

  afterAll(() => {
    __resetCompileContext();
    __clearInstanceRegistry();
    __setDevMode(originalDevMode);
    if (typeof pagesDir === "string") {
      rmSync(pagesDir, { force: true, recursive: true });
    }
  });

  test("answers HEAD like GET", async () => {
    const get = await app.handle(new Request("http://localhost/admin/a/b"));
    const head = await app.handle(new Request("http://localhost/admin/a/b", { method: "HEAD" }));
    expect(get.status).toBe(200);
    expect(head.status).toBe(200);
  });
});
