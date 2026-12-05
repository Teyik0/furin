import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AnyElysia, type Context, Elysia } from "elysia";
import { furin } from "../../../src/furin.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

declare global {
  var __furinGuardLoaderRuns: string[];
}
globalThis.__furinGuardLoaderRuns = [];

const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`,
  "signin.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/signin")
  .config({ mode: "ssr" })
  .page(() => <p>sign in</p>);`,
  "$.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/$")
  .config({ mode: "ssr", params: t.Object({ _splat: t.String() }) })
  .loader(() => {
    globalThis.__furinGuardLoaderRuns.push("catch-all");
    return {};
  })
  .page(() => <p>catch-all</p>);`,
  "dashboard/route.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard")
  .config({ mode: "ssr" })
  .loader(() => {
    globalThis.__furinGuardLoaderRuns.push("layout");
    return { org: "acme" };
  })
  .layout(({ children }) => <section>{children}</section>);`,
  "dashboard/index.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard/")
  .config({ mode: "ssr" })
  .loader(() => {
    globalThis.__furinGuardLoaderRuns.push("page");
    return { secret: "s3cret" };
  })
  .page(({ secret }) => <p>{secret}</p>);`,
  "items/$id.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/items/$id")
  .config({ mode: "ssr", params: t.Object({ id: t.Numeric() }), query: t.Object({ page: t.Optional(t.Numeric()) }) })
  .page(() => <p>item</p>);`,
};

describe.each(["development", "production"] as const)("%s", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "page-guard-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    // The documented guard: an Elysia beforeHandle around the mount.
    const guard = new Elysia().onBeforeHandle("global", ({ request, redirect }) => {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith("/dashboard") && !request.headers.get("cookie")) {
        return redirect("/signin");
      }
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

  test("a guard on the mount runs before every loader of the chain", async () => {
    globalThis.__furinGuardLoaderRuns = [];
    const document = await app.handle(new Request("http://localhost/dashboard"));
    const data = await app.handle(new Request("http://localhost/dashboard?_furin=data"));

    expect(document.status).toBe(302);
    expect(document.headers.get("location")).toBe("/signin");
    expect(await data.text()).toContain("/signin");
    expect(globalThis.__furinGuardLoaderRuns).toEqual([]);

    const allowed = await app.handle(
      new Request("http://localhost/dashboard", { headers: { cookie: "session=1" } })
    );
    expect(allowed.status).toBe(200);
    expect(globalThis.__furinGuardLoaderRuns.toSorted()).toEqual(["layout", "page"]);
  });
});

describe.each(["development", "production"] as const)("%s furin({ beforeHandle })", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;
  const seen: string[] = [];

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "page-guard-option-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    const beforeHandle = ({ request, redirect }: Context) => {
      const { pathname, search } = new URL(request.url);
      seen.push(pathname + search);
      if (pathname !== "/signin" && !request.headers.get("cookie")) {
        return redirect("/signin");
      }
    };
    if (mode === "development") {
      __setDevMode(true);
      app = new Elysia().use(await furin({ beforeHandle, pagesDir, style: "tanstack" }));
    } else {
      __setDevMode(false);
      ({ app } = await mountProductionPages(
        { pagesDir, prefix: "", style: "tanstack" },
        "",
        beforeHandle
      ));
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

  test("guards page documents and navigation data before every loader", async () => {
    globalThis.__furinGuardLoaderRuns = [];
    const document = await app.handle(new Request("http://localhost/dashboard"));
    const data = await app.handle(new Request("http://localhost/dashboard?_furin=data"));
    const catchAll = await app.handle(new Request("http://localhost/anything/else"));

    expect(document.status).toBe(302);
    expect(document.headers.get("location")).toBe("/signin");
    expect(await data.text()).toContain("/signin");
    expect(catchAll.status).toBe(302);
    expect(globalThis.__furinGuardLoaderRuns).toEqual([]);
    expect((await app.handle(new Request("http://localhost/signin"))).status).toBe(200);
  });

  test("guards a page whose params or query fail validation", async () => {
    const params = await app.handle(new Request("http://localhost/items/abc"));
    const query = await app.handle(new Request("http://localhost/items/1?page=abc"));
    const data = await app.handle(new Request("http://localhost/items/abc?_furin=data"));

    expect(params.status).toBe(302);
    expect(params.headers.get("location")).toBe("/signin");
    expect(query.status).toBe(302);
    expect(await data.text()).toContain("/signin");
  });

  test("never runs for Furin's assets and endpoints", async () => {
    seen.length = 0;
    await app.handle(new Request("http://localhost/_client/entry.js"));
    await app.handle(new Request("http://localhost/_furin/events/client.js"));
    await app.handle(new Request("http://localhost/public/logo.svg"));
    expect(seen).toEqual([]);
  });
});
