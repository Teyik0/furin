import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { treaty } from "@elysia/eden";
import { type AnyElysia, Elysia } from "elysia";
import { furinSync } from "../../../src/client.ts";
import { type FurinI18nOptions, type FurinOptions, furin } from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

interface RootCalls {
  __unmatchedApi: unknown;
  __unmatchedRootCalls: number;
  __unmatchedViewer: PromiseWithResolvers<string>;
}
const calls = globalThis as unknown as RootCalls;

/** A nextjs-style app whose root layout has `config` and `loader` as given. */
function rootFiles(config: string, loader: string): { [path: string]: string } {
  return {
    "layout.tsx": `import { defineRootRoute, HeadContent, notFound, Scripts } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRootRoute()
  .config(${config})
  ${loader}
  .head(({ name }) => ({ meta: [{ title: name + " title" }] }))
  .notFound(() => <h1>Page missing</h1>)
  .layout(({ children, name }) => (
    <html lang="en">
      <head><HeadContent /></head>
      <body><header>{name}</header>{children}<Scripts /></body>
    </html>
  ));`,
    "page.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/").config({ mode: "ssr" }).page(() => <main>home</main>);`,
  };
}

const COUNTED_LOADER = `.loader(async () => {
    (globalThis as any).__unmatchedRootCalls += 1;
    return { name: "Shop A" };
  })`;

let pagesDir: string | undefined;
const originalDevMode = IS_DEV;

async function mount(
  mode: "development" | "production",
  files: { [path: string]: string },
  i18n?: FurinI18nOptions,
  beforeHandle?: FurinOptions["beforeHandle"]
): Promise<(path: string, headers?: HeadersInit) => Promise<Response>> {
  calls.__unmatchedRootCalls = 0;
  mkdirSync(TMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TMP_ROOT, "unmatched-root-"));
  pagesDir = dir;
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), source);
  }
  let app: AnyElysia;
  if (mode === "development") {
    __setDevMode(true);
    app = new Elysia().use(await furin({ beforeHandle, i18n, pagesDir: dir, style: "nextjs" }));
  } else {
    __setDevMode(false);
    const instance = { pagesDir: dir, prefix: "", style: "nextjs" } as const;
    ({ app } = await mountProductionPages(instance, "test", beforeHandle, i18n));
  }
  return (path, headers) => app.handle(new Request(`http://localhost${path}`, { headers }));
}

afterEach(() => {
  setSystemTime();
  __resetCacheState();
  __resetCompileContext();
  __clearInstanceRegistry();
  __setDevMode(originalDevMode);
  if (pagesDir !== undefined) {
    rmSync(pagesDir, { force: true, recursive: true });
    pagesDir = undefined;
  }
});

// Production first: the development runtime registers a process-wide page plugin.
describe.each(["production", "development"] as const)("unmatched URL (%s)", (mode) => {
  test("renders the root not-found inside the root layout, with its loader data and head", async () => {
    const get = await mount(mode, rootFiles(`{ mode: "ssr" }`, COUNTED_LOADER));

    const response = await get("/nope");

    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain("<header>Shop A</header>");
    expect(html).toContain("<h1>Page missing</h1>");
    expect(html).toContain("<title>Shop A title</title>");
    expect(calls.__unmatchedRootCalls).toBe(1);
  });

  test("loads an ISR root once for every unmatched URL until it revalidates", async () => {
    const get = await mount(mode, rootFiles(`{ mode: "isr", revalidate: 60 }`, COUNTED_LOADER));
    const start = Date.now();
    setSystemTime(start);

    for (const path of ["/wp-login", "/admin/setup", "/old/page", "/nope?x=1"]) {
      // biome-ignore lint/performance/noAwaitInLoops: one bot request after another.
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(await response.text()).toContain("<header>Shop A</header>");
    }
    expect(calls.__unmatchedRootCalls).toBe(1);

    setSystemTime(start + 61_000);
    expect(await (await get("/another")).text()).toContain("<header>Shop A</header>");
    expect(calls.__unmatchedRootCalls).toBe(2);
  });

  test("keeps the minimal 404 for a query the root schema rejects, without caching it", async () => {
    const get = await mount(
      mode,
      rootFiles(
        `{ mode: "isr", revalidate: 60, query: t.Object({ q: t.Optional(t.Numeric()) }) }`,
        COUNTED_LOADER
      )
    );

    const responses = await Promise.all([get("/nope?q=bad&junk=1"), get("/nope?q=bad&junk=2")]);

    expect(responses.map((response) => response.status)).toEqual([404, 404]);
    for (const html of await Promise.all(responses.map((response) => response.text()))) {
      expect(html).not.toContain("<header>");
    }
    expect(calls.__unmatchedRootCalls).toBe(0);
  });

  test.each([
    ["throws", `throw new Error("database down")`],
    ["calls notFound()", "notFound()"],
  ])("keeps the minimal 404 document when the root loader %s", async (_, failure) => {
    const get = await mount(
      mode,
      rootFiles(
        `{ mode: "ssr" }`,
        `.loader(async () => {
    (globalThis as any).__unmatchedRootCalls += 1;
    ${failure};
    return { name: "Shop A" };
  })`
      )
    );

    const response = await get("/nope");

    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain("<h1>Page missing</h1>");
    expect(html).not.toContain("<header>");
    expect(calls.__unmatchedRootCalls).toBe(1);
  });

  test("answers the root loader's redirect, as every page under the root does", async () => {
    const get = await mount(
      mode,
      rootFiles(
        `{ mode: "ssr" }`,
        `.loader(({ redirect }) => {
    throw redirect("/maintenance", 307);
  })`
      )
    );

    const response = await get("/nope");

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/maintenance");
  });

  test("renders the root layout in the URL's served locale, and keeps an offline locale's 404", async () => {
    const get = await mount(
      mode,
      rootFiles(
        `{ mode: "ssr" }`,
        `.loader(({ locale }) => {
    (globalThis as any).__unmatchedRootCalls += 1;
    return { name: "Shop " + locale };
  })`
      ),
      {
        locales: ["fr", "en", "de"],
        resolve: async () => ({ defaultLocale: "fr", locales: ["fr", "en"] }),
        tags: ["locales"],
      }
    );

    const english = await get("/en/nope");
    expect(english.status).toBe(404);
    expect(await english.text()).toContain("<header>Shop en</header>");

    const offline = await get("/de/nope");
    expect(offline.status).toBe(404);
    expect(offline.headers.get("cache-control")).toBe("private, no-store");
    const html = await offline.text();
    expect(html).toContain("<h1>Page missing</h1>");
    expect(html).not.toContain("<header>");
    expect(calls.__unmatchedRootCalls).toBe(1);
  });

  test("keeps one cached ISR root per served locale", async () => {
    const get = await mount(
      mode,
      rootFiles(
        `{ mode: "isr", revalidate: 60 }`,
        `.loader(({ locale }) => {
    (globalThis as any).__unmatchedRootCalls += 1;
    return { name: "Shop " + locale };
  })`
      ),
      {
        locales: ["fr", "en"],
        resolve: async () => ({ defaultLocale: "fr", locales: ["fr", "en"] }),
        tags: ["locales"],
      }
    );

    expect(await (await get("/en/a")).text()).toContain("<header>Shop en</header>");
    expect(await (await get("/fr/b")).text()).toContain("<header>Shop fr</header>");
    expect(await (await get("/en/c")).text()).toContain("<header>Shop en</header>");
    expect(calls.__unmatchedRootCalls).toBe(2);
  });

  test.each([
    ["a missing file", "/x.png", undefined],
    ["the favicon", "/favicon.ico", undefined],
    ["a request that accepts no HTML", "/nope", { accept: "application/json" }],
    ["navigation data", "/nope?_furin=data", undefined],
  ])("does not run the root loader for %s", async (_, path, headers) => {
    const get = await mount(mode, rootFiles(`{ mode: "ssr" }`, COUNTED_LOADER));

    const response = await get(path, headers);

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("<header>");
    expect(calls.__unmatchedRootCalls).toBe(0);
  });

  test("runs the root requestLoader per request, never sharing a visitor's data", async () => {
    const get = await mount(mode, {
      ...rootFiles(`{ mode: "isr", revalidate: 60 }`, COUNTED_LOADER),
      "layout.tsx": `import { Suspense } from "react";
import { Await, defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "isr", revalidate: 60 })
  .requestLoader(({ cookies }) => ({ viewer: String(cookies.get("user") ?? "guest") }))
  ${COUNTED_LOADER}
  .notFound(() => <h1>Page missing</h1>)
  .layout(({ children, name, viewer }) => (
    <html lang="en">
      <head><HeadContent /></head>
      <body>
        <header>{name}</header>
        <Suspense fallback={null}><Await resolve={viewer}>{(v) => <b>viewer:{v}</b>}</Await></Suspense>
        {children}
        <Scripts />
      </body>
    </html>
  ));`,
    });

    const alice = await get("/nope", { cookie: "user=alice" });
    const bob = await get("/other", { cookie: "user=bob" });

    for (const response of [alice, bob]) {
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    const [aliceHtml, bobHtml] = await Promise.all([alice.text(), bob.text()]);
    expect(aliceHtml).toContain("<header>Shop A</header>");
    expect(aliceHtml).toContain("viewer:<!-- -->alice");
    expect(aliceHtml).not.toContain("bob");
    expect(bobHtml).toContain("viewer:<!-- -->bob");
    expect(bobHtml).not.toContain("alice");
    // The public loader stays cached; the request loader ran for each visitor.
    expect(calls.__unmatchedRootCalls).toBe(1);
  });

  test("keeps the minimal 404 document when the root requestLoader throws", async () => {
    const get = await mount(mode, {
      ...rootFiles(`{ mode: "isr" }`, COUNTED_LOADER),
      "layout.tsx": `import { use } from "react";
import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "isr" })
  .requestLoader((): { viewer: string } => {
    throw new Error("session store down");
  })
  ${COUNTED_LOADER}
  .notFound(() => <h1>Page missing</h1>)
  .layout(({ children, name, viewer }) => (
    <html lang="en">
      <head><HeadContent /></head>
      <body><header>{name}:{use(viewer)}</header>{children}<Scripts /></body>
    </html>
  ));`,
    });

    const response = await get("/nope");

    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain("<h1>Page missing</h1>");
    expect(html).not.toContain("<header>");
  });

  test("does not run the root loader when furin({ beforeHandle }) answers", async () => {
    const get = await mount(
      mode,
      rootFiles(`{ mode: "ssr" }`, COUNTED_LOADER),
      undefined,
      ({ request }) =>
        request.headers.has("authorization") ? undefined : new Response(null, { status: 401 })
    );

    const denied = await get("/nope");
    expect(denied.status).toBe(404);
    expect(await denied.text()).not.toContain("<header>");
    expect(calls.__unmatchedRootCalls).toBe(0);

    const allowed = await get("/nope", { authorization: "Bearer x" });
    expect(await allowed.text()).toContain("<header>Shop A</header>");
    expect(calls.__unmatchedRootCalls).toBe(1);
  });

  test("streams the 404 shell before a slow request field settles", async () => {
    calls.__unmatchedViewer = Promise.withResolvers<string>();
    const get = await mount(mode, {
      ...rootFiles(`{ mode: "isr" }`, COUNTED_LOADER),
      "layout.tsx": `import { Suspense } from "react";
import { Await, defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "isr" })
  .requestLoader(() => ({ viewer: (globalThis as any).__unmatchedViewer.promise as Promise<string> }))
  ${COUNTED_LOADER}
  .notFound(() => <h1>Page missing</h1>)
  .layout(({ children, name, viewer }) => (
    <html lang="en">
      <head><HeadContent /></head>
      <body>
        <header>{name}</header>
        <Suspense fallback={null}><Await resolve={viewer}>{(v) => <b>viewer:{v}</b>}</Await></Suspense>
        {children}
        <Scripts />
      </body>
    </html>
  ));`,
    });

    const response = await get("/nope");

    expect(response.status).toBe(404);
    calls.__unmatchedViewer.resolve("late");
    const html = await response.text();
    expect(html).toContain("<header>Shop A</header>");
    expect(html).toContain("late");
  });

  test("renders the root layout's useQuery from the reads its loader made", async () => {
    let reads = 0;
    calls.__unmatchedApi = treaty(
      new Elysia().get("/products", () => {
        reads += 1;
        return ["Teapot"];
      })
    ).use(furinSync);
    const get = await mount(mode, {
      ...rootFiles(`{ mode: "ssr" }`, ""),
      "layout.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
import { useQuery } from "@teyik0/furin/client";
const api = (globalThis as any).__unmatchedApi;
function Products() {
  const { data } = useQuery(api.products.get.live());
  return <b>products:{data?.[0] ?? "loading"}</b>;
}
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .loader(async () => {
    await api.products.get.live();
    return { name: "Shop A" };
  })
  .notFound(() => <h1>Page missing</h1>)
  .layout(({ children, name }) => (
    <html lang="en">
      <head><HeadContent /></head>
      <body><header>{name}</header><Products />{children}<Scripts /></body>
    </html>
  ));`,
    });

    const html = await (await get("/nope")).text();

    expect(html).toContain("<header>Shop A</header>");
    expect(html).toContain("products:<!-- -->Teapot");
    expect(reads).toBe(1);
  });
});
