import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AnyElysia, type Context, Elysia } from "elysia";
import type { RuntimeData } from "../../../src/client/internal/runtime-types.ts";
import { furin } from "../../../src/furin.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { parseDeferredNdjson } from "../../../src/shared/deferred-ndjson.ts";
import { navigationDataHref } from "../../../src/shared/navigation-data.ts";
import { ROUTE_MATCHES_KEY, type SerializedRouteMatch } from "../../../src/shared/route-matches.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

declare global {
  var __furinKeepRuns: string[];
  var __furinKeepFail: boolean;
}
globalThis.__furinKeepRuns = [];
globalThis.__furinKeepFail = false;

const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ name: "generator", content: "furin" }] }))
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`,
  "dashboard/route.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard")
  .config({ mode: "ssr", staleTime: 60_000 })
  .loader(() => {
    globalThis.__furinKeepRuns.push("layout");
    return { org: "acme" };
  })
  .layout(({ children }) => <section>{children}</section>);`,
  "dashboard/a.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard/a")
  .config({ mode: "ssr" })
  .loader(() => {
    globalThis.__furinKeepRuns.push("a");
    return { page: "a" };
  })
  .page(({ page }) => <p>{page}</p>);`,
  "dashboard/b.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard/b")
  .config({ mode: "ssr" })
  .loader(() => {
    globalThis.__furinKeepRuns.push("b");
    return { page: "b" };
  })
  .head(({ page }) => ({ meta: [{ title: page }] }))
  .page(({ page }) => <p>{page}</p>);`,
  "themed/route.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/themed")
  .config({ mode: "ssr", query: t.Object({ theme: t.Optional(t.String()) }), staleTime: 60_000 })
  .loader(({ query }) => {
    globalThis.__furinKeepRuns.push("themed");
    return { theme: query.theme ?? "light" };
  })
  .layout(({ children }) => <section>{children}</section>);`,
  "themed/list.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/themed/list")
  .config({ mode: "ssr", query: t.Object({ tab: t.Optional(t.String()) }) })
  .page(() => <p>list</p>);`,
  "lazy/route.tsx": `import { defer, defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/lazy")
  .config({ mode: "ssr", query: t.Object({ sort: t.Optional(t.String()) }), staleTime: 60_000 })
  .loader(({ query }) => {
    globalThis.__furinKeepRuns.push("lazy");
    return defer({
      sorted: (async () => {
        await Bun.sleep(1);
        return query.sort ?? "new";
      })(),
    });
  })
  .layout(({ children }) => <section>{children}</section>);`,
  "lazy/list.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/lazy/list")
  .config({ mode: "ssr" })
  .page(() => <p>lazy</p>);`,
  "dashboard/reads.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard/reads")
  .config({ mode: "ssr" })
  .loader(async (context) => {
    globalThis.__furinKeepRuns.push("reads");
    await Bun.sleep(1);
    return { seen: await context.org };
  })
  .page(({ seen }) => <p>{seen}</p>);`,
  "dashboard/tabs.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/dashboard/tabs")
  .config({
    mode: "ssr",
    query: t.Object({ tab: t.Optional(t.String()) }),
  })
  .page(() => <p>tabs</p>);`,
  "dashboard/fails.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard/fails")
  .config({ mode: "ssr" })
  .loader(() => {
    throw new Response("gone", { status: 410 });
  })
  .page(() => <p>never</p>);`,
  "org/$orgId/route.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/org/$orgId")
  .config({ mode: "ssr", params: t.Object({ orgId: t.String() }), staleTime: 60_000 })
  .loader(({ params }) => {
    globalThis.__furinKeepRuns.push(\`org \${params.orgId}\`);
    return { orgName: params.orgId };
  })
  .layout(({ children }) => <section>{children}</section>);`,
  "org/$orgId/$tab.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/org/$orgId/$tab")
  .config({ mode: "ssr", params: t.Object({ orgId: t.String(), tab: t.String() }) })
  .page(({ params }) => <p>{params.tab}</p>);`,
  "shop/route.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/shop")
  .config({ mode: "ssr", staleTime: 60_000 })
  .loader(() => {
    globalThis.__furinKeepRuns.push("shop");
    return { shop: "Acme" };
  })
  .head(({ shop }) => ({ meta: [{ name: "application-name", content: shop }] }))
  .layout(({ children }) => <section>{children}</section>);`,
  "shop/a.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/shop/a")
  .config({ mode: "ssr" })
  .page(() => <p>a</p>);`,
  "shop/b.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/shop/b")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: "B" }] }))
  .page(() => <p>b</p>);`,
  "static/route.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/static")
  .config({ mode: "ssr", staleTime: 60_000 })
  .loader(() => {
    globalThis.__furinKeepRuns.push("static");
    return { session: "s1" };
  })
  .head(() => ({ meta: [{ name: "application-name", content: "Static" }] }))
  .layout(({ children }) => <section>{children}</section>);`,
  "static/a.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/static/a")
  .config({ mode: "ssr" })
  .page(() => <p>a</p>);`,
  "static/b.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/static/b")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: "B" }] }))
  .page(() => <p>b</p>);`,
  "dashboard/titled.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard/titled")
  .config({ mode: "ssr" })
  .head(({ org }) => ({ meta: [{ title: \`\${org} · titled\` }] }))
  .page(() => <p>titled</p>);`,
  "dashboard/reports/route.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard/reports")
  .config({ mode: "ssr" })
  .head(({ org }) => ({ meta: [{ name: "description", content: \`\${org} reports\` }] }))
  .layout(({ children }) => <div>{children}</div>);`,
  "dashboard/reports/x.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/dashboard/reports/x")
  .config({ mode: "ssr" })
  .page(() => <p>x</p>);`,
  "fragile/route.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/fragile")
  .config({ mode: "ssr", staleTime: 60_000 })
  .loader(() => {
    globalThis.__furinKeepRuns.push("fragile");
    if (globalThis.__furinKeepFail) {
      throw new Error("fragile layout failed");
    }
    return { label: "ok" };
  })
  .layout(({ children }) => <section>{children}</section>);`,
  "fragile/a.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/fragile/a")
  .config({ mode: "ssr" })
  .page(() => <p>a</p>);`,
  "fragile/b.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/fragile/b")
  .config({ mode: "ssr" })
  .head(({ label }) => ({ meta: [{ title: label }] }))
  .page(() => <p>b</p>);`,
  "settings/route.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/settings")
  .config({ mode: "ssr" })
  .loader(() => {
    globalThis.__furinKeepRuns.push("settings");
    return { theme: "dark" };
  })
  .layout(({ children }) => <section>{children}</section>);`,
  "settings/a.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/settings/a")
  .config({ mode: "ssr" })
  .page(() => <p>a</p>);`,
  "settings/b.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/settings/b")
  .config({ mode: "ssr" })
  .page(() => <p>b</p>);`,
};

async function navigationData(
  app: AnyElysia,
  path: string,
  keep: string | undefined
): Promise<RuntimeData> {
  const response = await app.handle(
    new Request(`http://localhost${navigationDataHref(path)}`, {
      headers: keep === undefined ? {} : { "x-furin-keep": keep },
    })
  );
  const body = response.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  return (await parseDeferredNdjson(body, undefined)).syncData;
}

function matches(data: RuntimeData): SerializedRouteMatch[] {
  return data[ROUTE_MATCHES_KEY] as SerializedRouteMatch[];
}

function keepToken(data: RuntimeData, index: number): string {
  const match = matches(data)[index];
  if (match?.status !== "success" || match.keep === undefined) {
    throw new Error(`segment ${index} carries no keep token`);
  }
  return match.keep.token;
}

describe.each(["development", "production"] as const)("%s", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "layout-keep-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    if (mode === "development") {
      __setDevMode(true);
      app = new Elysia().use(await furin({ pagesDir, style: "tanstack" }));
    } else {
      __setDevMode(false);
      ({ app } = await mountProductionPages({ pagesDir, prefix: "", style: "tanstack" }, ""));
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

  test("a kept layout's loader is skipped and its data is not serialized again", async () => {
    const first = await navigationData(app, "/dashboard/a", undefined);
    const token = keepToken(first, 1);
    globalThis.__furinKeepRuns = [];

    const second = await navigationData(app, "/dashboard/b", token);

    expect(globalThis.__furinKeepRuns).toEqual(["b"]);
    expect(second.org).toBeUndefined();
    expect(second.page).toBe("b");
    // The page's head() reads its own field, not the kept layout's.
    expect(second.__furinTitle).toBe("b");
    expect(matches(second)[1]).toEqual({
      fields: {},
      keep: { kept: true, staleTime: 60_000, token },
      status: "success",
    });
  });

  test("a layout without staleTime runs its loader on every navigation, as before", async () => {
    const first = await navigationData(app, "/settings/a", undefined);
    expect(matches(first)[1]).toEqual({ fields: { theme: "theme" }, status: "success" });
    const token = keepToken(await navigationData(app, "/dashboard/a", undefined), 1);
    globalThis.__furinKeepRuns = [];

    const second = await navigationData(app, "/settings/b", token);

    expect(globalThis.__furinKeepRuns).toEqual(["settings"]);
    expect(second.theme).toBe("dark");
  });

  test("a kept layout loads when its own head() reads its data", async () => {
    const token = keepToken(await navigationData(app, "/shop/a", undefined), 1);
    globalThis.__furinKeepRuns = [];

    const data = await navigationData(app, "/shop/b", token);

    expect(globalThis.__furinKeepRuns).toEqual(["shop"]);
    expect(data.shop).toBe("Acme");
    expect(matches(data)[1]).toEqual({
      fields: { shop: "shop" },
      keep: { staleTime: 60_000, token },
      status: "success",
    });
    expect(data.__furinHead).toEqual({
      meta: [
        { name: "generator", content: "furin" },
        { name: "application-name", content: "Acme" },
        { title: "B" },
      ],
    });
  });

  test("a kept layout loads when the page's head() reads its fields", async () => {
    const token = keepToken(await navigationData(app, "/dashboard/a", undefined), 1);
    globalThis.__furinKeepRuns = [];

    const data = await navigationData(app, "/dashboard/titled", token);

    expect(globalThis.__furinKeepRuns).toEqual(["layout"]);
    expect(data.__furinTitle).toBe("acme · titled");
    expect(matches(data)[1]).toMatchObject({ fields: { org: "org" }, keep: { token } });
  });

  test("a kept layout loads when a deeper layout's head() reads its fields", async () => {
    const token = keepToken(await navigationData(app, "/dashboard/a", undefined), 1);
    globalThis.__furinKeepRuns = [];

    const data = await navigationData(app, "/dashboard/reports/x", token);

    expect(globalThis.__furinKeepRuns).toEqual(["layout"]);
    expect(data.__furinHead).toEqual({
      meta: [
        { name: "generator", content: "furin" },
        { name: "description", content: "acme reports" },
      ],
    });
  });

  test("a layout with a static head() stays kept: no loader runs for the heads", async () => {
    const token = keepToken(await navigationData(app, "/static/a", undefined), 1);
    globalThis.__furinKeepRuns = [];

    const data = await navigationData(app, "/static/b", token);

    expect(globalThis.__furinKeepRuns).toEqual([]);
    expect(matches(data)[1]).toMatchObject({ keep: { kept: true, token } });
    expect(data.__furinHead).toEqual({
      meta: [
        { name: "generator", content: "furin" },
        { name: "application-name", content: "Static" },
        { title: "B" },
      ],
    });
  });

  test("a kept layout a head() starts fails its own segment, the heads above still apply", async () => {
    const token = keepToken(await navigationData(app, "/fragile/a", undefined), 1);
    globalThis.__furinKeepRuns = [];
    globalThis.__furinKeepFail = true;
    try {
      const data = await navigationData(app, "/fragile/b", token);

      expect(globalThis.__furinKeepRuns).toEqual(["fragile"]);
      expect(matches(data).map((match) => match.status)).toEqual(["success", "error"]);
      expect(data.__furinHead).toEqual({ meta: [{ name: "generator", content: "furin" }] });
    } finally {
      globalThis.__furinKeepFail = false;
    }
  });

  test("a page failure under a kept layout belongs to the page", async () => {
    const token = keepToken(await navigationData(app, "/dashboard/a", undefined), 1);
    globalThis.__furinKeepRuns = [];

    const data = await navigationData(app, "/dashboard/fails", token);

    expect(globalThis.__furinKeepRuns).toEqual([]);
    expect(matches(data).map((match) => match.status)).toEqual([
      "success",
      "success",
      "success",
      "error",
    ]);
    expect(matches(data)[1]).toEqual({
      fields: {},
      keep: { kept: true, staleTime: 60_000, token },
      status: "success",
    });
  });

  test("a layout is kept only for its own params", async () => {
    const token = keepToken(await navigationData(app, "/org/1/home", undefined), 1);
    globalThis.__furinKeepRuns = [];

    await navigationData(app, "/org/1/billing", token);
    expect(globalThis.__furinKeepRuns).toEqual([]);
    await navigationData(app, "/org/2/home", token);
    expect(globalThis.__furinKeepRuns).toEqual(["org 2"]);
  });

  test("a layout is kept across a query change it does not read", async () => {
    const token = keepToken(await navigationData(app, "/dashboard/tabs?tab=1", undefined), 1);
    globalThis.__furinKeepRuns = [];

    const data = await navigationData(app, "/dashboard/tabs?tab=2", token);

    expect(globalThis.__furinKeepRuns).toEqual([]);
    expect(matches(data)[1]).toMatchObject({ keep: { kept: true, token } });
  });

  test("a layout is not kept when a query param it read changed", async () => {
    const token = keepToken(
      await navigationData(app, "/themed/list?theme=dark&tab=1", undefined),
      1
    );
    globalThis.__furinKeepRuns = [];

    await navigationData(app, "/themed/list?theme=dark&tab=2", token);
    expect(globalThis.__furinKeepRuns).toEqual([]);
    await navigationData(app, "/themed/list?tab=2", token);
    expect(globalThis.__furinKeepRuns).toEqual(["themed"]);
  });

  test("a malformed keep token loads the layout", async () => {
    globalThis.__furinKeepRuns = [];
    await navigationData(app, "/themed/list?theme=dark", "x~%E0%A4%A");
    expect(globalThis.__furinKeepRuns).toEqual(["themed"]);
  });

  test("a layout with deferred data depends on the whole query", async () => {
    const token = keepToken(await navigationData(app, "/lazy/list?sort=top", undefined), 1);
    globalThis.__furinKeepRuns = [];

    await navigationData(app, "/lazy/list?sort=new", token);
    expect(globalThis.__furinKeepRuns).toEqual(["lazy"]);
  });

  test("a kept layout still loads when a descendant loader reads its fields", async () => {
    const token = keepToken(await navigationData(app, "/dashboard/a", undefined), 1);
    globalThis.__furinKeepRuns = [];

    const data = await navigationData(app, "/dashboard/reads", token);

    expect(globalThis.__furinKeepRuns).toEqual(["reads", "layout"]);
    expect(data.seen).toBe("acme");
    expect(data.org).toBe("acme");
    expect(matches(data)[1]).toEqual({
      fields: { org: "org" },
      keep: { staleTime: 60_000, token },
      status: "success",
    });
  });
});

const ROOT_FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr", staleTime: 60_000 })
  .loader(() => {
    globalThis.__furinKeepRuns.push("root");
    return { session: "s1" };
  })
  .layout(({ children }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`,
  "catalog/route.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/catalog")
  .config({ mode: "isr", revalidate: 60 })
  .loader(() => {
    globalThis.__furinKeepRuns.push("catalog");
    return { catalog: "spring" };
  })
  .layout(({ children }) => <section>{children}</section>);`,
  "catalog/a.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/catalog/a")
  .config({ mode: "ssr" })
  .loader(() => {
    globalThis.__furinKeepRuns.push("a");
    return { item: "a" };
  })
  .page(({ item }) => <p>{item}</p>);`,
  "catalog/b.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/catalog/b")
  .config({ mode: "ssr" })
  .loader(() => {
    globalThis.__furinKeepRuns.push("b");
    return { item: "b" };
  })
  .page(({ item }) => <p>{item}</p>);`,
};

describe.each(["development", "production"] as const)("%s root staleTime", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;
  const pageGuardSeen: string[] = [];

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "layout-keep-root-"));
    for (const [path, source] of Object.entries(ROOT_FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    const guard = new Elysia().onBeforeHandle("global", ({ request, redirect }) => {
      if (request.headers.get("x-deny") === "guard") {
        return redirect("/signin");
      }
    });
    const beforeHandle = ({ request, redirect }: Context) => {
      pageGuardSeen.push(new URL(request.url).pathname);
      if (request.headers.get("x-deny") === "page") {
        return redirect("/signin");
      }
    };
    if (mode === "development") {
      __setDevMode(true);
      app = new Elysia().use(guard).use(await furin({ beforeHandle, pagesDir, style: "tanstack" }));
    } else {
      __setDevMode(false);
      const mounted = await mountProductionPages(
        { pagesDir, prefix: "", style: "tanstack" },
        "",
        beforeHandle
      );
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

  test("the root is kept while an ISR layout below it still comes from its segment cache", async () => {
    const token = keepToken(await navigationData(app, "/catalog/a", undefined), 0);
    globalThis.__furinKeepRuns = [];

    const fresh = await navigationData(app, "/catalog/b", token);
    expect(globalThis.__furinKeepRuns.toSorted()).toEqual(["b", "catalog"]);
    expect(fresh.catalog).toBe("spring");
    globalThis.__furinKeepRuns = [];

    const data = await navigationData(app, "/catalog/b", token);

    expect(globalThis.__furinKeepRuns).toEqual(["b"]);
    expect(data.session).toBeUndefined();
    expect(data.catalog).toBe("spring");
    expect(matches(data)[0]).toEqual({
      fields: {},
      keep: { kept: true, staleTime: 60_000, token },
      status: "success",
    });
    expect(matches(data)[1]).toEqual({ fields: { catalog: "catalog" }, status: "success" });
  });

  test("Elysia guards and furin({ beforeHandle }) still run on a navigation that keeps layouts", async () => {
    const token = keepToken(await navigationData(app, "/catalog/a", undefined), 0);
    globalThis.__furinKeepRuns = [];
    pageGuardSeen.length = 0;

    const responses = await Promise.all(
      ["guard", "page"].map((deny) =>
        app.handle(
          new Request("http://localhost/catalog/b?_furin=data", {
            headers: { "x-deny": deny, "x-furin-keep": token },
          })
        )
      )
    );

    const bodies = await Promise.all(responses.map((response) => response.text()));
    expect(bodies.every((body) => body.includes("/signin"))).toBe(true);
    expect(pageGuardSeen).toEqual(["/catalog/b"]);
    expect(globalThis.__furinKeepRuns).toEqual([]);
  });
});
