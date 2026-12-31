import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { version } from "../../../package.json";
import { vercel } from "../../../src/adapter/vercel.ts";
import { buildApp } from "../../../src/build/index.ts";
import { ssgRouteCache } from "../../../src/server/cache/ssg.ts";
import { __resetTemplateState } from "../../../src/server/render/template.ts";
import { queryTags } from "../../../src/shared/sync-query.ts";
import {
  createTmpApp,
  keyPagesForPrefix,
  type TmpApp,
  writeAppFile,
} from "../../support/app-fixtures.ts";
import { withBuildStub } from "../../support/with-build-stub.ts";

const tmpApps: TmpApp[] = [];

function createVercelApp(): TmpApp {
  const app = createTmpApp("cli-app");
  tmpApps.push(app);
  writeAppFile(
    app.path,
    "src/server.ts",
    [
      'import { furin, revalidatePath, revalidateTag } from "@teyik0/furin";',
      'import { Elysia } from "elysia";',
      'import { initLogger } from "evlog";',
      'import * as ReactDomServer from "react-dom/server";',
      'import { userHydrate } from "./build/hydrate";',
      "",
      'initLogger({ env: { service: "vercel-test" } });',
      "",
      "const app = new Elysia()",
      '  .get("/api/health", () => userHydrate)',
      '  .get("/api/renderer", () => typeof ReactDomServer.resume)',
      '  .post("/api/revalidate", () => {',
      '    revalidatePath("/", "page");',
      '    return "invalidated";',
      "  })",
      '  .post("/api/revalidate-tag", () => {',
      '    revalidateTag("news,world");',
      '    return "tag invalidated";',
      "  })",
      '  .use(await furin({ style: "tanstack", pagesDir: "./src/pages" }));',
      "",
      "if (import.meta.main) {",
      "  app.listen(3000);",
      "}",
      "",
      "export default app;",
      "",
    ].join("\n")
  );
  writeAppFile(app.path, "src/build/hydrate.ts", 'export const userHydrate = "user hydrate";\n');
  writeAppFile(app.path, "public/user.txt", "user static asset");
  writeAppFile(app.path, "public/favicon.ico", "test favicon");
  writeAppFile(
    app.path,
    "src/pages/news.tsx",
    [
      'import { defineRoute } from "@teyik0/furin";',
      "",
      "export const route = defineRoute(\"/news\")",
      '  .config({ mode: "isr", revalidate: 90, tags: ["news,world"] })',
      "  .page(() => <main>News</main>);",
      "",
    ].join("\n")
  );
  writeAppFile(
    app.path,
    "src/pages/search.tsx",
    [
      'import { t } from "elysia";',
      'import { defineRoute } from "@teyik0/furin";',
      "",
      "export const route = defineRoute(\"/search\")",
      '  .config({ mode: "isr", query: t.Object({ q: t.Optional(t.String()) }), revalidate: 90 })',
      '  .loader(({ query }) => ({ q: query.q }))',
      '  .page(({ q }) => <main>Search: {q}</main>);',
      "",
    ].join("\n")
  );
  writeAppFile(
    app.path,
    "src/pages/events/$slug.tsx",
    [
      'import { defineRoute } from "@teyik0/furin";',
      'import { t } from "elysia";',
      "",
      "export const route = defineRoute(\"/events/$slug\")",
      '  .config({ mode: "isr", params: t.Object({ slug: t.String() }), revalidate: 90 })',
      '  .staticParams(() => [{ slug: "launch" }])',
      '  .page(({ params }) => <main>Event: {params.slug}</main>);',
      "",
    ].join("\n")
  );
  writeAppFile(
    app.path,
    "src/pages/offers.tsx",
    [
      'import { t } from "elysia";',
      'import { defineRoute } from "@teyik0/furin";',
      "",
      "export const route = defineRoute(\"/offers\")",
      '  .config({ mode: "ssg", query: t.Object({ coupon: t.Optional(t.String()) }) })',
      '  .page(({ query }) => <main>Coupon: {query.coupon}</main>);',
      "",
    ].join("\n")
  );
  return app;
}

function cleanupTmpApps(): void {
  ssgRouteCache().clear();
  __resetTemplateState();
  while (tmpApps.length > 0) {
    tmpApps.pop()?.cleanup();
  }
}

afterEach(cleanupTmpApps);

describe.serial("Vercel deployment adapter", () => {
  test("emits CDN assets, a Bun catch-all function, and native SSG/ISR prerenders", (done) => {
    async function runScenario(): Promise<void> {
      const app = createVercelApp();
      writeAppFile(
        app.path,
        "src/pages/{-$lang}/promo.tsx",
        `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/{-$lang}/promo")
  .config({ mode: "ssg", params: t.Object({ lang: t.Optional(t.String()) }) })
  .staticParams(() => [{ lang: "fr" }])
  .page(() => <main>Promo</main>);`
      );
      writeAppFile(
        app.path,
        "src/pages/account/route.tsx",
        `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/account")
  .config({ mode: "ssr" })
  .loader(({ request }) => ({ session: request.headers.get("cookie") }))
  .layout(({ children, session }) => <section>{session}{children}</section>);`
      );
      writeAppFile(
        app.path,
        "src/pages/account/index.tsx",
        `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/account/")
  .config({ mode: "isr", revalidate: 90 })
  .loader(() => ({ catalog: "Coffee" }))
  .page(({ catalog }) => <main>{catalog}</main>);`
      );
      writeAppFile(
        app.path,
        "src/pages/catalog/route.tsx",
        `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/catalog")
  .config({ mode: "isr", revalidate: 5 })
  .loader(() => ({ heading: "Catalog" }))
  .layout(({ children, heading }) => <section>{heading}{children}</section>);`
      );
      writeAppFile(
        app.path,
        "src/pages/catalog/index.tsx",
        `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/catalog/")
  .config({ mode: "ssg" })
  .loader(() => ({ product: "Coffee" }))
  .page(({ product }) => <main>{product}</main>);`
      );
      writeAppFile(app.path, "public/_client/_hydrate.js", "public collision");
      const buildConfigs: Bun.BuildConfig[] = [];
      const userPlugin: Bun.BunPlugin = { name: "test-user-plugin", setup() {} };

      const result = await withBuildStub(
        () =>
          buildApp({
            analyze: true,
            plugins: [userPlugin],
            rootDir: app.path,
            target: vercel({ regions: ["cdg1"] }),
          }),
        (config) => {
          buildConfigs.push(config);
        }
      );

      const outputDir = join(app.path, ".vercel/output");
      const functionsDir = join(outputDir, "functions");
      const serverFunctionDir = join(functionsDir, "__server.func");
      const config = JSON.parse(readFileSync(join(outputDir, "config.json"), "utf8"));
      const functionConfig = JSON.parse(
        readFileSync(join(serverFunctionDir, ".vc-config.json"), "utf8")
      );
      const bootstrap = readFileSync(join(serverFunctionDir, "index.js"), "utf8");

      expect(config.version).toBe(3);
      expect(config.framework).toEqual({ name: "furin", version });
      expect(config.routes).toContainEqual({ handle: "filesystem" });
      // Navigation data shares the page URL, so it must bypass prerendered
      // documents (which ignore `_furin`) and reach the Bun function.
      const dataRoute = config.routes.findIndex(
        (rule: { has?: unknown }) => rule.has !== undefined
      );
      expect(config.routes[dataRoute]).toEqual({
        dest: "/__server",
        has: [{ key: "_furin", type: "query", value: "data" }],
        src: "/(.*)",
      });
      expect(dataRoute).toBeLessThan(
        config.routes.findIndex((rule: { handle?: string }) => rule.handle === "filesystem")
      );
      expect(config.routes).toContainEqual({
        dest: "/news-isr?__furin_path=$__furin_path",
        src: "(?<__furin_path>/news)",
      });
      expect(config.routes).toContainEqual({
        dest: "/__server",
        src: "(?<__furin_path>/account)",
      });
      expect(existsSync(join(functionsDir, "account-isr.prerender-config.json"))).toBe(false);
      const catalogPrerender = JSON.parse(
        readFileSync(join(functionsDir, "catalog-isr.prerender-config.json"), "utf8")
      );
      expect(catalogPrerender.expiration).toBe(5);
      expect(existsSync(join(functionsDir, "catalog-ssg.prerender-config.json"))).toBe(false);
      expect(config.routes).toContainEqual({
        dest: "/blog/hello-world-ssg?__furin_path=$__furin_path",
        src: "(?<__furin_path>/blog/hello-world)",
      });
      expect(config.routes).toContainEqual({
        dest: "/blog/[slug]-ssg?__furin_path=$__furin_path",
        src: "(?<__furin_path>/blog/[^/]+)",
      });
      // `?` is not portable in function directory names: `:lang?` becomes `[[lang]]`.
      expect(config.routes).toContainEqual({
        dest: "/[[lang]]/promo-ssg?__furin_path=$__furin_path",
        src: "(?<__furin_path>(?:/[^/]+)?/promo)",
      });
      expect(existsSync(join(functionsDir, "[[lang]]/promo-ssg.func"))).toBe(true);
      expect(config.routes.at(-1)).toEqual({ dest: "/__server", src: "/(.*)" });

      expect(functionConfig).toEqual({
        handler: "index.js",
        launcherType: "Nodejs",
        runtime: "bun1.4.x",
        regions: ["cdg1"],
        shouldAddHelpers: false,
        supportsResponseStreaming: true,
      });
      expect(bootstrap).toContain('import("./handler.js")');
      expect(bootstrap).toContain("furin_module_init");
      expect(bootstrap).toContain("furin_server_init");
      expect(bootstrap).toContain("vercel_cold_start");
      expect(
        existsSync(join(app.path, ".furin/build/analysis/vercel-server.json"))
      ).toBe(true);
      expect(existsSync(join(outputDir, "static/_client/_hydrate.js"))).toBe(true);
      expect(readFileSync(join(outputDir, "static/_client/_hydrate.js"), "utf8")).not.toBe(
        "public collision"
      );
      expect(existsSync(join(outputDir, "static/.gitkeep"))).toBe(true);
      expect(lstatSync(join(functionsDir, "news-isr.func")).isSymbolicLink()).toBe(true);
      const newsPrerender = JSON.parse(
        readFileSync(join(functionsDir, "news-isr.prerender-config.json"), "utf8")
      );
      expect(newsPrerender.expiration).toBe(90);
      expect(newsPrerender.sourcePath).toBe("/news");
      expect(newsPrerender.allowQuery).toEqual(["__furin_path"]);
      expect(newsPrerender.fallback).toBe("news-isr.prerender-fallback.html");
      expect(newsPrerender.initialHeaders["vercel-cache-tag"]).toBe("/news,news%2Cworld");
      expect(readFileSync(join(functionsDir, newsPrerender.fallback), "utf8")).toContain("News");
      const searchPrerender = JSON.parse(
        readFileSync(join(functionsDir, "search-isr.prerender-config.json"), "utf8")
      );
      expect(searchPrerender.fallback).toBeUndefined();
      expect(searchPrerender.allowQuery).toEqual(["__furin_path", "q"]);
      const offersPrerender = JSON.parse(
        readFileSync(join(functionsDir, "offers-ssg.prerender-config.json"), "utf8")
      );
      expect(offersPrerender.fallback).toBeUndefined();
      expect(offersPrerender.allowQuery).toEqual(["__furin_path", "coupon"]);
      const eventPrerender = JSON.parse(
        readFileSync(join(functionsDir, "events/launch-isr.prerender-config.json"), "utf8")
      );
      expect(eventPrerender.expiration).toBe(90);
      expect(eventPrerender.allowQuery).toEqual(["__furin_path"]);
      expect(eventPrerender.fallback).toBe("launch-isr.prerender-fallback.html");
      const helloPrerender = JSON.parse(
        readFileSync(join(functionsDir, "blog/hello-world-ssg.prerender-config.json"), "utf8")
      );
      expect(helloPrerender.fallback).toBe("hello-world-ssg.prerender-fallback.html");
      // Prerendered paths of one dynamic route group under its pattern.
      expect(helloPrerender.sourcePath).toBe("/blog/:slug");
      expect(
        readFileSync(
          join(functionsDir, "blog/hello-world-ssg.prerender-fallback.html"),
          "utf8"
        )
      ).toContain("Blog post page");

      const rootPrerender = JSON.parse(
        readFileSync(join(functionsDir, "index-ssg.prerender-config.json"), "utf8")
      );
      expect(rootPrerender.expiration).toBe(false);
      expect(rootPrerender.fallback).toBe("index-ssg.prerender-fallback.html");
      expect(rootPrerender.initialHeaders).toEqual({
        "content-type": "text/html; charset=utf-8",
        "vercel-cache-tag": "/",
      });
      expect(readFileSync(join(functionsDir, rootPrerender.fallback), "utf8")).toContain(
        "Home page"
      );

      const captureEntry = join(app.path, ".furin/build/vercel/_furin-app.ts");
      const serverBuild = buildConfigs.find((build) => build.entrypoints.includes(captureEntry));
      expect(serverBuild?.entrypoints[0]).toEndWith(join("src", "adapter", "vercel", "handler.ts"));
      const runtimeData = JSON.parse(
        readFileSync(join(serverFunctionDir, "furin-vercel.json"), "utf8")
      );
      expect(runtimeData.prerenderAliases).toContainEqual([
        "/news-isr",
        "^(?:(?<__furin_path>/news))$",
      ]);
      const serverPluginNames = serverBuild?.plugins?.map((plugin) => plugin.name) ?? [];
      expect(serverPluginNames).toContain("elysia-aot");
      expect(serverPluginNames).toContain("test-user-plugin");
      expect(serverPluginNames.indexOf("test-user-plugin")).toBeLessThan(
        serverPluginNames.indexOf("elysia-aot")
      );
      expect(
        readFileSync(join(app.path, ".furin/build/vercel/_furin-application.ts"), "utf8")
      ).toContain("export default __serverModule.default");

      const manifest = result.targets.vercel;
      if (!manifest || !("isrRoutes" in manifest)) {
        throw new TypeError("Expected the Vercel target manifest");
      }
      expect(manifest.isrRoutes).toEqual(["/catalog", "/events/:slug", "/news", "/search"]);
      expect(manifest.outputDir).toBe(".vercel/output");
      expect(manifest.ssgRoutes).toEqual(["/", "/blog/hello-world", "/fr/promo"]);
    }

    runScenario().then(() => done(), done);
  });

  test("sends unknown params of a dynamicParams: false route to the server function, not to a prerender", async () => {
    const app = createVercelApp();
    writeAppFile(
      app.path,
      "src/pages/docs/$slug.tsx",
      `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
const calls = globalThis as { staticParamsCalls?: number };
export const route = defineRoute("/docs/$slug")
  .config({ dynamicParams: false, mode: "ssg", params: t.Object({ slug: t.String() }) })
  .staticParams(() => {
    calls.staticParamsCalls = (calls.staticParamsCalls ?? 0) + 1;
    return (process.env.FURIN_TEST_SLUGS ?? "intro").split(",").map((slug) => ({ slug }));
  })
  .loader(({ params }) => ({ slug: params.slug }))
  .notFound(() => <main>no such doc</main>)
  .page(({ slug }) => <main>Doc {slug}</main>);`
    );
    await buildApp({ rootDir: app.path, target: "vercel" });

    const outputDir = join(app.path, ".vercel/output");
    const functionsDir = join(outputDir, "functions");
    const config = JSON.parse(readFileSync(join(outputDir, "config.json"), "utf8")) as {
      routes: { dest?: string; has?: unknown; src?: string }[];
    };
    // The first page route a document request matches (navigation data has its own rule).
    const destination = (path: string) =>
      config.routes.find(
        (rule) => rule.has === undefined && rule.src && new RegExp(`^${rule.src}$`).test(path)
      )?.dest;

    expect(destination("/docs/intro")).toBe("/docs/intro-ssg?__furin_path=$__furin_path");
    expect(destination("/docs/unknown")).toBe("/__server");
    expect(existsSync(join(functionsDir, "docs/[slug]-ssg.func"))).toBe(false);
    expect(existsSync(join(functionsDir, "docs/[slug]-ssg.prerender-config.json"))).toBe(false);
    const intro = JSON.parse(
      readFileSync(join(functionsDir, "docs/intro-ssg.prerender-config.json"), "utf8")
    );
    expect(readFileSync(join(functionsDir, "docs", intro.fallback), "utf8")).toContain("Doc ");
    // Without dynamicParams: false, a dynamic route keeps its pattern prerender.
    expect(destination("/blog/unknown")).toBe("/blog/[slug]-ssg?__furin_path=$__furin_path");
    expect(existsSync(join(functionsDir, "blog/[slug]-ssg.prerender-config.json"))).toBe(true);

    // The function answers from the build's list: a slug staticParams() would
    // return now ("later") stays unknown until the next build.
    const handlerUrl = pathToFileURL(join(functionsDir, "__server.func/index.js")).href;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const handler = (await import(${JSON.stringify(handlerUrl)})).default;
        const answer = async (url) => {
          const response = await handler.fetch(new Request("http://furin.test" + url));
          return { body: await response.text(), cacheControl: response.headers.get("cache-control"), status: response.status };
        };
        const result = {
          known: await answer("/docs/intro"),
          later: await answer("/docs/later"),
          unknown: await answer("/docs/unknown"),
        };
        console.log("__FURIN_RESULT__" + JSON.stringify({ ...result, calls: globalThis.staticParamsCalls ?? 0 }));
        process.exit(0);`,
      ],
      {
        cwd: app.path,
        env: { ...process.env, FURIN_TEST_SLUGS: "intro,later" },
        stderr: "pipe",
        stdout: "pipe",
      }
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const line = stdout.split("\n").find((entry) => entry.startsWith("__FURIN_RESULT__"));
    if (line === undefined) {
      throw new Error(`Generated handler did not report a result:\n${stdout}\n${stderr}`);
    }
    const result = JSON.parse(line.slice("__FURIN_RESULT__".length));
    expect(result.known.status).toBe(200);
    expect(result.known.body).toContain("Doc ");
    for (const unknown of [result.unknown, result.later]) {
      expect(unknown.status).toBe(404);
      expect(unknown.body).toContain("no such doc");
      expect(unknown.cacheControl).toContain("no-store");
    }
    expect(result.calls).toBe(0);
  });

  test("localizes an i18n app listed in config.apps", async () => {
    const app = createTmpApp("cli-app");
    tmpApps.push(app);
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import { Elysia } from "elysia";
const i18n = {
  locales: ["fr", "en", "de"],
  resolve: async () => ({ defaultLocale: "fr", locales: ["fr", "en"] }),
  tags: ["locales"],
};
const app = new Elysia().use(await furin({ i18n, pagesDir: "./src/pages", style: "tanstack" }));
export default app;
`
    );
    writeAppFile(
      app.path,
      "src/pages/about.tsx",
      `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/about").config({ mode: "ssg" }).page(() => <main>About</main>);`
    );
    await buildApp({
      apps: [
        {
          i18n: { locales: ["fr", "en", "de"], tags: ["locales"] },
          pagesDir: "src/pages",
          style: "tanstack",
        },
      ],
      rootDir: app.path,
      target: "vercel",
    });

    const config = JSON.parse(
      readFileSync(join(app.path, ".vercel/output/config.json"), "utf8")
    ) as { routes: { dest?: string; has?: unknown; src?: string }[] };
    const destination = (path: string) =>
      config.routes.find(
        (rule) => rule.has === undefined && rule.src && new RegExp(`^${rule.src}$`).test(path)
      )?.dest;
    expect(destination("/fr/about")).toBe("/fr/about-ssg?__furin_path=$__furin_path");
    expect(destination("/about")).toBe("/__server");
  });

  test("routes only the furin({ i18n }) locales to prerenders, and every other path to the redirecting function", async () => {
    // Vercel's system variable: without i18n.origin, hreflang links use the production domain.
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "shop.example";
    const app = createTmpApp("cli-app");
    tmpApps.push(app);
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import { Elysia } from "elysia";
const i18n = {
  locales: ["fr", "en", "de"],
  resolve: async () => ({ defaultLocale: "fr", locales: ["fr", "en"] }),
  tags: ["locales"],
};
const app = new Elysia().use(await furin({ i18n, pagesDir: "./src/pages", style: "tanstack" }));
export default app;
`
    );
    writeAppFile(
      app.path,
      "src/pages/blog/$slug.tsx",
      `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/blog/$slug")
  .config({ mode: "ssg", params: t.Object({ slug: t.String() }) })
  .staticParams(() => [{ slug: "hello" }])
  .page(({ params }) => <main>Post {params.slug}</main>);`
    );
    try {
      await buildApp({ rootDir: app.path, target: "vercel" });
    } finally {
      delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    }

    const outputDir = join(app.path, ".vercel/output");
    const functionsDir = join(outputDir, "functions");
    const config = JSON.parse(readFileSync(join(outputDir, "config.json"), "utf8")) as {
      routes: { dest?: string; has?: unknown; src?: string }[];
    };
    const destination = (path: string) =>
      config.routes.find(
        (rule) => rule.has === undefined && rule.src && new RegExp(`^${rule.src}$`).test(path)
      )?.dest;

    expect(destination("/fr/blog/hello")).toBe("/fr/blog/hello-ssg?__furin_path=$__furin_path");
    expect(destination("/de/blog/other")).toBe(
      "/[locale]/blog/[slug]-ssg?__furin_path=$__furin_path"
    );
    expect(destination("/blog/hello")).toBe("/__server");
    expect(destination("/it/blog/hello")).toBe("/__server");
    const fr = JSON.parse(
      readFileSync(join(functionsDir, "fr/blog/hello-ssg.prerender-config.json"), "utf8")
    );
    expect(fr.initialHeaders["vercel-cache-tag"]).toContain("locales");
    expect(readFileSync(join(functionsDir, "fr/blog", fr.fallback), "utf8")).toContain(
      'href="https://shop.example/en/blog/hello" hrefLang="en"'
    );

    const handlerUrl = pathToFileURL(join(functionsDir, "__server.func/index.js")).href;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const handler = (await import(${JSON.stringify(handlerUrl)})).default;
        const answer = async (url) => {
          const response = await handler.fetch(new Request("http://furin.test" + url));
          return { cacheControl: response.headers.get("cache-control"), location: response.headers.get("location"), status: response.status };
        };
        console.log("__FURIN_RESULT__" + JSON.stringify({ offline: await answer("/de/blog/hello"), redirect: await answer("/blog/hello") }));
        process.exit(0);`,
      ],
      { cwd: app.path, stderr: "pipe", stdout: "pipe" }
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const line = stdout.split("\n").find((entry) => entry.startsWith("__FURIN_RESULT__"));
    if (line === undefined) {
      throw new Error(`Generated handler did not report a result:\n${stdout}\n${stderr}`);
    }
    const result = JSON.parse(line.slice("__FURIN_RESULT__".length));
    expect(result.redirect).toEqual({
      cacheControl: "private, no-store",
      location: "/fr/blog/hello",
      status: 307,
    });
    expect(result.offline.status).toBe(404);
    expect(result.offline.cacheControl).toContain("no-store");
  });

  test("reads i18n.revalidate's locale list again in waitUntil, and purges the pages' tags when it changed", async () => {
    const app = createTmpApp("cli-app");
    tmpApps.push(app);
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import { Elysia } from "elysia";
const i18n = {
  locales: ["fr", "en", "de"],
  origin: "https://shop.example",
  resolve: async () => ({ defaultLocale: "fr", locales: globalThis.liveLocales ?? ["fr", "en"] }),
  revalidate: 1,
  tags: ["locales"],
};
const app = new Elysia().use(await furin({ i18n, pagesDir: "./src/pages", style: "tanstack" }));
export default app;
`
    );
    writeAppFile(
      app.path,
      "src/pages/blog/$slug.tsx",
      `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/blog/$slug")
  .config({ mode: "ssr", params: t.Object({ slug: t.String() }) })
  .page(({ params }) => <main>Post {params.slug}</main>);`
    );
    await buildApp({ rootDir: app.path, target: "vercel" });

    const handlerUrl = pathToFileURL(
      join(app.path, ".vercel/output/functions/__server.func/index.js")
    ).href;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const pending = [];
        const purged = [];
        const cache = new Map();
        globalThis[Symbol.for("@vercel/request-context")] = {
          get: () => ({
            addCacheTag: async () => undefined,
            cache: {
              get: async (key) => cache.get(key)?.value ?? null,
              set: async (key, value, options) => { cache.set(key, { value, tags: options.tags }); },
              expireTag: async (tags) => {
                for (const [key, entry] of cache) {
                  if (entry.tags.some((tag) => tags.includes(tag))) cache.delete(key);
                }
              },
            },
            purge: { invalidateByTag: async (tags) => { purged.push(tags); } },
            waitUntil: (promise) => { pending.push(promise); },
          }),
        };
        const handler = (await import(${JSON.stringify(handlerUrl)})).default;
        const status = async () => (await handler.fetch(new Request("http://furin.test/de/blog/hello"))).status;
        const before = await status();
        globalThis.liveLocales = ["fr", "en", "de"];
        await Bun.sleep(1100);
        const stale = await status();
        const waited = pending.length;
        await Promise.all(pending);
        const after = await status();
        console.log("__FURIN_RESULT__" + JSON.stringify({ after, before, purged, stale, waited }));
        process.exit(0);`,
      ],
      { cwd: app.path, stderr: "pipe", stdout: "pipe" }
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const line = stdout.split("\n").find((entry) => entry.startsWith("__FURIN_RESULT__"));
    if (line === undefined) {
      throw new Error(`Generated handler did not report a result:\n${stdout}\n${stderr}`);
    }
    const result = JSON.parse(line.slice("__FURIN_RESULT__".length));
    expect(result.before).toBe(404);
    // Served the list known while the function reads it again, kept alive by waitUntil.
    expect(result.stale).toBe(404);
    expect(result.waited).toBeGreaterThan(0);
    expect(result.after).toBe(200);
    // The CDN drops the pages rendered against the old list.
    expect(result.purged).toContainEqual(["locales"]);
  }, 60_000);

  test("serves a furin({ site }) app from its function, whose cache keeps each host apart", async () => {
    const app = createTmpApp("cli-app");
    tmpApps.push(app);
    // The shared app's ISR catch-all overlaps the site app's paths.
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import { Elysia } from "elysia";
const app = new Elysia()
  .use(await furin({ pagesDir: "./src/pages", style: "tanstack" }))
  .use(
    await furin({ pagesDir: "./src/shop", prefix: "/shop", site: { key: (host) => host }, style: "tanstack" })
  );
export default app;
`
    );
    writeAppFile(
      app.path,
      "src/pages/$.tsx",
      `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/$")
  .config({ mode: "isr", params: t.Object({ _splat: t.String() }), revalidate: 90 })
  .page(() => <main>shared</main>);`
    );
    // It also enumerates a path the site app serves.
    writeAppFile(
      app.path,
      "src/pages/$section/$slug.tsx",
      `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/$section/$slug")
  .config({ mode: "isr", params: t.Object({ section: t.String(), slug: t.String() }), revalidate: 90 })
  .staticParams(() => [{ section: "shop", slug: "news" }])
  .page(() => <main>shared</main>);`
    );
    writeAppFile(
      app.path,
      "src/shop/__root.tsx",
      readFileSync(join(app.path, "src/pages/__root.tsx"), "utf8")
    );
    writeAppFile(
      app.path,
      "src/shop/news.tsx",
      `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/shop/news")
  .config({ mode: "isr", revalidate: 90 })
  .loader((context) => ({ shop: (context as unknown as { site: string }).site }))
  .page(({ shop }) => <main>{"shop=" + shop}</main>);`
    );
    await buildApp({ rootDir: app.path, target: "vercel" });

    const outputDir = join(app.path, ".vercel/output");
    const config = JSON.parse(readFileSync(join(outputDir, "config.json"), "utf8")) as {
      routes: { dest?: string; has?: unknown; src?: string }[];
    };
    const destination = (path: string) =>
      config.routes.find(
        (rule) => rule.has === undefined && rule.src && new RegExp(`^${rule.src}$`).test(path)
      )?.dest;
    // Vercel keys a prerender on its path: every host would share it.
    expect(destination("/shop/news")).toBe("/__server");
    expect(existsSync(join(outputDir, "functions/shop/news-isr.prerender-config.json"))).toBe(
      false
    );
    expect(config.routes.some((rule) => rule.dest?.startsWith("/shop/news"))).toBe(false);

    const handlerUrl = pathToFileURL(join(outputDir, "functions/__server.func/index.js")).href;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const handler = (await import(${JSON.stringify(handlerUrl)})).default;
        const page = (host) => handler.fetch(new Request("http://" + host + "/shop/news")).then((response) => response.text());
        console.log("__FURIN_RESULT__" + JSON.stringify([await page("shop-a.example"), await page("shop-b.example")]));
        process.exit(0);`,
      ],
      { cwd: app.path, stderr: "pipe", stdout: "pipe" }
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const line = stdout.split("\n").find((entry) => entry.startsWith("__FURIN_RESULT__"));
    if (line === undefined) {
      throw new Error(`Generated handler did not report a result:\n${stdout}\n${stderr}`);
    }
    const [shopA, shopB] = JSON.parse(line.slice("__FURIN_RESULT__".length)) as string[];
    expect(shopA).toContain("shop=shop-a.example");
    expect(shopB).toContain("shop=shop-b.example");
  });

  test("rejects a server entry that neither exports its app nor calls listen", async () => {
    const app = createTmpApp("cli-app");
    tmpApps.push(app);
    const serverPath = join(app.path, "src/server.ts");
    writeAppFile(
      app.path,
      "src/server.ts",
      readFileSync(serverPath, "utf8").replace("export default app;", "")
    );

    await expect(
      withBuildStub(() => buildApp({ rootDir: app.path, target: "vercel" }))
    ).rejects.toThrow("must export the Elysia app as default");
  });

  test("serves no request before the application's async plugins resolve", async () => {
    const app = createTmpApp("cli-app");
    tmpApps.push(app);
    writeAppFile(
      app.path,
      "src/server.ts",
      [
        'import { furin } from "@teyik0/furin";',
        'import { Elysia } from "elysia";',
        "",
        "const guard = Bun.sleep(50).then(() => {",
        '  if (process.env.FURIN_TEST_GUARD === "reject") throw new Error("guard plugin failed");',
        '  return process.env.FURIN_TEST_GUARD === "deny"',
        '    ? new Elysia({ name: "guard" }).onRequest(({ status }) => status(401, "denied"))',
        "    : new Elysia();",
        "});",
        "",
        "const app = new Elysia()",
        "  .use(guard)",
        '  .get("/api/health", () => "ok")',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: generated source text
        '  .use(await furin({ style: "tanstack", pagesDir: `${import.meta.dir}/pages` }));',
        "",
        "export default app;",
        "",
      ].join("\n")
    );
    await buildApp({ rootDir: app.path, target: "vercel" });
    const handlerUrl = pathToFileURL(
      join(app.path, ".vercel/output/functions/__server.func/handler.js")
    ).href;
    const run = async (guard: string): Promise<string> => {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `const handler = await import(${JSON.stringify(handlerUrl)}).then(
            (module) => module.default,
            (error) => {
              console.log("__FURIN_RESULT__import-rejected:" + error.message);
              process.exit(0);
            }
          );
          const response = await handler.fetch(new Request("http://furin.test/api/health"));
          console.log("__FURIN_RESULT__" + response.status);
          process.exit(0);`,
        ],
        {
          cwd: app.path,
          env: { ...process.env, FURIN_TEST_GUARD: guard },
          stderr: "pipe",
          stdout: "pipe",
        }
      );
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const result = stdout.split("\n").find((line) => line.startsWith("__FURIN_RESULT__"));
      if (result === undefined) {
        throw new Error(`Generated handler did not report a result:\n${stdout}\n${stderr}`);
      }
      return result.slice("__FURIN_RESULT__".length);
    };

    expect(await run("deny")).toBe("401");
    expect(await run("reject")).toBe("import-rejected:guard plugin failed");
  });

  test("tags an ISR prerender with the query tags its render read", async () => {
    const app = createTmpApp("cli-app");
    tmpApps.push(app);
    writeAppFile(
      app.path,
      "src/cards-api.ts",
      [
        'import { treaty } from "@elysia/eden";',
        'import { furinSync } from "@teyik0/furin/client";',
        'import { Elysia } from "elysia";',
        "",
        'export const cards = new Elysia({ name: "cards" }).get("/cards", ({ set }) => {',
        '  set.headers["x-furin-query"] = JSON.stringify({ id: "cards", scope: {}, session: "public" });',
        "  return { count: 1 };",
        "});",
        "export const api = treaty(cards).use(furinSync);",
        "",
      ].join("\n")
    );
    writeAppFile(
      app.path,
      "src/server.ts",
      [
        'import { furin } from "@teyik0/furin";',
        'import { Elysia } from "elysia";',
        'import { cards } from "./cards-api.ts";',
        "",
        'export default new Elysia({ name: "app" })',
        "  .use(cards)",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: generated source text
        '  .use(await furin({ style: "tanstack", pagesDir: `${import.meta.dir}/pages` }));',
        "",
      ].join("\n")
    );
    writeAppFile(
      app.path,
      "src/pages/cards.tsx",
      [
        'import { defineRoute } from "@teyik0/furin";',
        "",
        'export const route = defineRoute("/cards")',
        '  .config({ mode: "isr", revalidate: 90, tags: ["deck"] })',
        "  .loader(async () => {",
        '    const { api } = await import("../cards-api.ts");',
        "    return { count: (await api.cards.get.live()).data?.count ?? 0 };",
        "  })",
        "  .page(({ count }) => <main>{count}</main>);",
        "",
      ].join("\n")
    );
    await buildApp({ rootDir: app.path, target: "vercel" });
    const handlerUrl = pathToFileURL(
      join(app.path, ".vercel/output/functions/__server.func/index.js")
    ).href;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `globalThis[Symbol.for("@vercel/request-context")] = {
          get: () => ({ addCacheTag: async () => undefined, waitUntil: () => undefined }),
        };
        const handler = (await import(${JSON.stringify(handlerUrl)})).default;
        const response = await handler.fetch(new Request("http://furin.test/cards-isr?__furin_path=/cards"));
        console.log("__FURIN_RESULT__" + response.headers.get("vercel-cache-tag"));
        process.exit(0);`,
      ],
      { cwd: app.path, stderr: "pipe", stdout: "pipe" }
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const result = stdout.split("\n").find((line) => line.startsWith("__FURIN_RESULT__"));
    if (result === undefined) {
      throw new Error(`Generated handler did not report a result:\n${stdout}\n${stderr}`);
    }

    expect(result.slice("__FURIN_RESULT__".length).split(",")).toEqual([
      "/cards",
      "deck",
      ...queryTags({ id: "cards", scope: {} }).map((tag) => tag.replaceAll(",", "%2C")),
    ]);
  }, 60_000);

  test("treats a root requestLoader as PPR without running it during the build", async () => {
    const app = createVercelApp();
    const rootPath = join(app.path, "src/pages/__root.tsx");
    writeAppFile(
      app.path,
      "src/pages/__root.tsx",
      readFileSync(rootPath, "utf8").replace(
        ".layout(",
        '.requestLoader((): { user: string } => { throw new Error("private loader ran during build"); })\n  .layout('
      )
    );
    await buildApp({ rootDir: app.path, target: "vercel" });
    const config = JSON.parse(
      readFileSync(
        join(app.path, ".vercel/output/functions/index-ssg.prerender-config.json"),
        "utf8"
      )
    );
    expect(config.chain.outputPath).toBe("index-ssg");
    expect(config.initialHeaders["content-type"]).toContain("application/x-nextjs-pre-render");
    expect(config.allowQuery).toEqual(["__furin_path"]);
    const search = JSON.parse(
      readFileSync(
        join(app.path, ".vercel/output/functions/search-isr.prerender-config.json"),
        "utf8"
      )
    );
    expect(search.chain.outputPath).toBe("search-isr");
    expect(search.allowQuery).toEqual(["__furin_path", "q"]);
  });

  test("rejects a custom page cache instead of combining it with Vercel caching", async () => {
    const app = createVercelApp();
    const serverPath = join(app.path, "src/server.ts");
    writeAppFile(
      app.path,
      "src/server.ts",
      'import { createMemoryPageCache } from "@teyik0/furin/cache";\n' +
        readFileSync(serverPath, "utf8").replace(
          'furin({ style: "tanstack", pagesDir: "./src/pages" })',
          'furin({ style: "tanstack", pagesDir: "./src/pages", pageCache: createMemoryPageCache() })'
        )
    );
    await expect(buildApp({ rootDir: app.path, target: "vercel" })).rejects.toThrow(
      'pageCache cannot be configured with the "vercel" adapter'
    );
  });

  test("rejects application static mounts instead of shipping missing files", async () => {
    const app = createVercelApp();
    const serverPath = join(app.path, "src/server.ts");
    writeAppFile(app.path, "src/server.ts",
      'import { staticPlugin } from "@elysia/static";\n' +
      readFileSync(serverPath, "utf8").replace("new Elysia()", 'new Elysia().use(await staticPlugin({ assets: "./public", prefix: "/user-static" }))')
    );
    let failure: unknown;
    try {
      await buildApp({ rootDir: app.path, target: "vercel" });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) {
      throw new Error("Expected a failed static mount build");
    }
    expect(failure.errors.map(String).join("\n")).toContain("static mounts");
  });

  test("keeps SSR and personalized routes ahead of generic prerenders", (done) => {
    async function runScenario() {
    const app = createVercelApp();
    for (const [name, mode] of [["private", "ssr"], ["hello-world", "ssr"], ["account", "isr"]] as const) {
      writeAppFile(
        app.path,
        `src/pages/blog/${name}.tsx`,
        `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/blog/${name}").config({ mode: "${mode}" })
  ${mode === "isr" ? '.requestLoader(({ cookies }) => ({ user: cookies.get("session") }))' : ""}
  .page(() => <main>${name}</main>);`
      );
    }
    await buildApp({ rootDir: app.path, target: "vercel" });
    const output = join(app.path, ".vercel/output");
    const config = JSON.parse(readFileSync(join(output, "config.json"), "utf8")) as {
      routes: { src?: string; dest?: string }[];
    };
    for (const path of ["/blog/private", "/blog/hello-world"]) {
      const matched = config.routes.find((rule) => rule.src && new RegExp(`^${rule.src}$`).test(path));
      expect(matched?.dest).toBe("/__server");
    }
    const ppr = JSON.parse(readFileSync(join(output, "functions/blog/account-isr.prerender-config.json"), "utf8"));
    expect(ppr.chain.outputPath).toBe("blog/account-isr");
    expect(ppr.initialHeaders["content-type"]).toContain("application/x-nextjs-pre-render");
    expect(ppr.initialHeaders["cache-control"]).toBe("private, no-store");
    }
    runScenario().then(() => done(), done);
  });

  test("keeps prefixed apps and their CDN assets isolated", (done) => {
    async function runScenario(): Promise<void> {
      const app = createVercelApp();
      cpSync(join(app.path, "src/pages"), join(app.path, "src/admin"), { recursive: true });
      keyPagesForPrefix(app.path, "src/admin", "/admin");
      writeAppFile(
        app.path,
        "src/server.ts",
        [
          'import { furin } from "@teyik0/furin";',
          'import { Elysia } from "elysia";',
          "",
          "const app = new Elysia()",
          '  .use(await furin({ style: "tanstack", pagesDir: "./src/pages" }))',
          '  .use(await furin({ style: "tanstack", pagesDir: "./src/admin", prefix: "/admin" }));',
          "",
          "if (import.meta.main) {",
          "  app.listen(3000);",
          "}",
          "",
          "export default app;",
          "",
        ].join("\n")
      );

      await buildApp({
        apps: [
          { pagesDir: "src/pages", prefix: "", style: "tanstack" },
          { pagesDir: "src/admin", prefix: "/admin", style: "tanstack" },
        ],
        rootDir: app.path,
        target: "vercel",
      });

      const outputDir = join(app.path, ".vercel/output");
      const config = JSON.parse(readFileSync(join(outputDir, "config.json"), "utf8"));
      expect(existsSync(join(outputDir, "static/_client/index.html"))).toBe(true);
      expect(existsSync(join(outputDir, "static/admin/_client/index.html"))).toBe(true);
      expect(readFileSync(join(outputDir, "static/user.txt"), "utf8")).toBe("user static asset");
      expect(readFileSync(join(outputDir, "static/public/user.txt"), "utf8")).toBe(
        "user static asset"
      );
      expect(readFileSync(join(outputDir, "static/admin/public/user.txt"), "utf8")).toBe(
        "user static asset"
      );
      expect(readFileSync(join(outputDir, "static/favicon.ico"), "utf8")).toBe("test favicon");
      expect(readFileSync(join(outputDir, "static/admin/favicon.ico"), "utf8")).toBe(
        "test favicon"
      );
      expect(config.routes).toContainEqual({
        dest: "/admin-ssg?__furin_path=$__furin_path",
        src: "(?<__furin_path>/admin)",
      });
      const adminConfig = JSON.parse(
        readFileSync(
          join(outputDir, "functions/admin-ssg.prerender-config.json"),
          "utf8"
        )
      );
      expect(adminConfig.initialHeaders["vercel-cache-tag"]).toBe("/admin");
      expect(
        readFileSync(
          join(outputDir, "functions/admin-ssg.prerender-fallback.html"),
          "utf8"
        )
      ).toContain('src="/admin/_client/');
    }

    runScenario().then(() => done(), done);
  });

  test("runs the generated Web Handler without opening a TCP listener", async () => {
    const app = createVercelApp();
    writeAppFile(app.path, "src/pages/blog/$slug.tsx",
      readFileSync(join(app.path, "src/pages/blog/$slug.tsx"), "utf8")
        .replace('mode: "ssg",', 'mode: "ssg", tags: ["generic"],'));
    for (const name of ["tagged", "untagged"]) {
      writeAppFile(app.path, `src/pages/blog/${name}.tsx`,
        `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/blog/${name}").config({ mode: "ssg", tags: ${name === "tagged" ? '["specific"]' : "[]"} }).page(() => <main>${name}</main>);`);
    }
    writeAppFile(
      app.path,
      "src/pages/index.tsx",
      [
        'import { defineRoute } from "@teyik0/furin";',
        "",
        "let renderCount = 0;",
        "export const route = defineRoute(\"/\")",
        '  .config({ mode: "ssg" })',
        "  .loader(() => ({ renderCount: ++renderCount }))",
        '  .page(({ renderCount }) => <main>SSG render {renderCount}</main>);',
        "",
      ].join("\n")
    );
    writeAppFile(
      app.path,
      "src/pages/news.tsx",
      [
        'import { defineRoute } from "@teyik0/furin";',
        "",
        "let renderCount = 0;",
        "export const route = defineRoute(\"/news\")",
        '  .config({ mode: "isr", revalidate: 90, tags: ["news,world"] })',
        "  .loader(() => ({ renderCount: ++renderCount }))",
        '  .page(({ renderCount }) => <main>ISR render {renderCount}</main>);',
        "",
      ].join("\n")
    );
    writeAppFile(
      app.path,
      "src/pages/flight.tsx",
      `import { defineRoute } from "@teyik0/furin";
import { renderServerComponent } from "@teyik0/furin/rsc";
export const route = defineRoute("/flight")
  .config({ mode: "ssr" })
  .loader(async () => ({ article: await renderServerComponent(<h1>Flight article</h1>) }))
  .page(({ article }) => <main>{article}</main>);`
    );
    writeAppFile(
      app.path,
      "src/pages/account.tsx",
      `import { defineRoute } from "@teyik0/furin";
import { Suspense, use } from "react";
let calls = 0;
function User({ data }: { data: Promise<unknown> }) {
  return <strong>{String(use(data))}</strong>;
}
export const route = defineRoute("/account")
  .config({ mode: "isr", revalidate: 60, tags: ["news,world"] })
  .requestLoader(({ cookies }) => ({ user: cookies.get("session") }))
  .loader(() => ({ count: ++calls }))
  .page(({ count, user }) => <main>public:{count}<Suspense fallback="loading"><User data={user} /></Suspense></main>);`
    );
    await buildApp({ analyze: true, rootDir: app.path, target: "vercel" });

    const handlerPath = join(
      app.path,
      ".vercel/output/functions/__server.func/index.js"
    );
    const serverMetafile = JSON.parse(
      readFileSync(join(app.path, ".furin/build/analysis/vercel-server.json"), "utf8")
    ) as { inputs: { [path: string]: unknown } };
    const serverInputs = Object.keys(serverMetafile.inputs).filter(
      (path) => !path.startsWith("furin-production-runtime-stub:")
    );
    expect(serverInputs.some((path) => path.endsWith("/src/build/hydrate.ts"))).toBe(true);
    expect(serverInputs.some((path) => path.endsWith("/plugin/transform-client.ts"))).toBe(false);
    expect(
      serverInputs.some((path) => path.endsWith("/plugin/route-config.ts"))
    ).toBe(false);
    expect(
      serverInputs.some((path) => path.endsWith("/server/dev-page-plugin.ts"))
    ).toBe(false);
    expect(serverInputs.some((path) => path.includes("@elysiajs+static"))).toBe(false);
    const pprConfig = JSON.parse(readFileSync(join(app.path, ".vercel/output/functions/account-isr.prerender-config.json"), "utf8"));
    const fallbackBytes = readFileSync(join(app.path, ".vercel/output/functions", pprConfig.fallback));
    const fallbackStateLength = Number(pprConfig.initialHeaders["content-type"].match(/state-length=(\d+)/)[1]);
    const fallbackState = fallbackBytes.subarray(0, fallbackStateLength).toString();
    const script = `
      const pending = [];
      const purged = [];
      const registeredTags = [];
      const expiredTags = [];
      const cache = new Map();
      globalThis[Symbol.for("@vercel/request-context")] = {
        get: () => ({
          addCacheTag: async (tags) => { registeredTags.push(tags); },
          cache: {
            get: async (key) => cache.get(key)?.value ?? null,
            set: async (key, value, options) => { cache.set(key, { value, tags: options.tags }); },
            expireTag: async (tags) => {
              expiredTags.push(tags);
              for (const [key, entry] of cache) {
                if (entry.tags.some((tag) => tags.includes(tag))) cache.delete(key);
              }
            },
          },
          purge: {
            invalidateByTag: async (tags) => {
              purged.push(tags);
            },
          },
          waitUntil: (promise) => {
            pending.push(promise);
          },
        }),
      };
      const handler = (await import(${JSON.stringify(pathToFileURL(handlerPath).href)})).default;
      const fallbackResume = await handler.fetch(new Request("http://furin.test/" + ${JSON.stringify(pprConfig.chain.outputPath)}, {
        method: "POST", headers: { ...${JSON.stringify(pprConfig.chain.headers)}, cookie: "session=FallbackUser" },
        body: ${JSON.stringify(fallbackState)},
      }));
      const fallbackResumeBody = await fallbackResume.text();
      const flight = await handler.fetch(new Request("http://furin.test/flight"));
      const flightData = await handler.fetch(new Request("http://furin.test/flight?_furin=data"));
      const api = await handler.fetch(new Request("http://furin.test/api/health"));
      const renderer = await handler.fetch(new Request("http://furin.test/api/renderer"));
      const tagged = await handler.fetch(new Request("http://furin.test/blog/tagged?_furin=data"));
      const untagged = await handler.fetch(new Request("http://furin.test/blog/untagged?_furin=data"));
      const injected = await handler.fetch(new Request("http://furin.test/api/health?__furin_path=/news"));
      const ssgFirst = await handler.fetch(new Request("http://furin.test/index-ssg?__furin_path=/"));
      const ssgSecond = await handler.fetch(new Request("http://furin.test/index-ssg?__furin_path=/"));
      const offers = await handler.fetch(new Request("http://furin.test/offers-ssg?__furin_path=/offers&coupon=SALE"));
      const data = await handler.fetch(new Request("http://furin.test/?_furin=data"));
      const accountFirst = await handler.fetch(new Request("http://furin.test/account", { headers: { cookie: "session=alice" } }));
      const accountFirstBody = await accountFirst.text();
      const accountSecond = await handler.fetch(new Request("http://furin.test/account", { headers: { cookie: "session=bob" } }));
      const accountSecondBody = await accountSecond.text();
      const accountData = await handler.fetch(new Request("http://furin.test/account?_furin=data"));
      const { parseDeferredNdjson } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dir, "../../../src/shared/deferred-ndjson.ts")).href)});
      const accountDataCount = (await parseDeferredNdjson(accountData.body, undefined)).syncData.count;
      const tagInvalidation = await handler.fetch(new Request("http://furin.test/api/revalidate-tag", { method: "POST" }));
      await Promise.all(pending);
      const accountAfterPurge = await handler.fetch(new Request("http://furin.test/account"));
      const accountAfterPurgeBody = await accountAfterPurge.text();
      const isrFirst = await handler.fetch(new Request("http://furin.test/news-isr?__furin_path=/news"));
      const isrSecond = await handler.fetch(new Request("http://furin.test/news-isr?__furin_path=/news"));
      const invalidation = await handler.fetch(new Request("http://furin.test/api/revalidate", { method: "POST" }));
      const pendingCount = pending.length;
      await Promise.all(pending);
      const shell = await handler.fetch(new Request("http://furin.test/account-isr?__furin_path=/account"));
      const shellBytes = new Uint8Array(await shell.arrayBuffer());
      const stateLength = Number(shell.headers.get("content-type").match(/state-length=(\\d+)/)[1]);
      const state = new TextDecoder().decode(shellBytes.slice(0, stateLength));
      const publicShell = new TextDecoder().decode(shellBytes.slice(stateLength));
      const chainHeaders = ${JSON.stringify(pprConfig.chain.headers)};
      const continuation = await handler.fetch(new Request("http://furin.test/" + ${JSON.stringify(pprConfig.chain.outputPath)}, {
        method: "POST", headers: { ...chainHeaders, cookie: "session=Charlie" }, body: state,
      }));
      const invalid = await handler.fetch(new Request("http://furin.test/" + ${JSON.stringify(pprConfig.chain.outputPath)}, {
        method: "POST", headers: { "x-furin-ppr-resume": "forged" }, body: state,
      }));
      const wrongBuild = await handler.fetch(new Request("http://furin.test/" + ${JSON.stringify(pprConfig.chain.outputPath)}, {
        method: "POST", headers: chainHeaders, body: JSON.stringify({ ...JSON.parse(state), buildId: "old-build" }),
      }));
      console.log("__FURIN_RESULT__" + JSON.stringify({
        publicShell,
        fallbackResumeBody,
        continuationStatus: continuation.status,
        continuationBody: await continuation.text(),
        invalidStatus: invalid.status,
        wrongBuildStatus: wrongBuild.status,
        flightStatus: flight.status,
        flightBody: await flight.text(),
        flightDataStatus: flightData.status,
        apiBody: await api.text(),
        apiStatus: api.status,
        renderer: await renderer.text(),
        tagged: tagged.headers.get("vercel-cache-tag"),
        untagged: untagged.headers.get("vercel-cache-tag"),
        dataCacheControl: data.headers.get("cache-control"),
        dataTag: data.headers.get("vercel-cache-tag"),
        injectedBody: await injected.text(),
        invalidationBody: await invalidation.text(),
        isrFirstBody: await isrFirst.text(),
        isrSecondBody: await isrSecond.text(),
        isrTag: isrFirst.headers.get("vercel-cache-tag"),
        isrCacheControl: isrFirst.headers.get("cache-control"),
        isrCdnCacheControl: isrFirst.headers.get("cdn-cache-control"),
        pendingCount,
        purged,
        registeredTags,
        expiredTags,
        accountFirstBody,
        accountSecondBody,
        accountAfterPurgeBody,
        accountDataCount,
        accountCacheControl: accountFirst.headers.get("cache-control"),
        accountDataCacheControl: accountData.headers.get("cache-control"),
        ssgFirstBody: await ssgFirst.text(),
        ssgSecondBody: await ssgSecond.text(),
        ssgTag: ssgFirst.headers.get("vercel-cache-tag"),
        offersBody: await offers.text(),
        tagInvalidationBody: await tagInvalidation.text(),
        serverTiming: api.headers.get("server-timing"),
      }));
      process.exit(0);
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: app.path,
      stderr: "pipe",
      stdout: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const resultLine = stdout
      .split("\n")
      .find((line) => line.startsWith("__FURIN_RESULT__"));
    if (resultLine === undefined) {
      throw new Error(`Generated handler did not report a result:\n${stdout}`);
    }
    const result = JSON.parse(resultLine.slice("__FURIN_RESULT__".length));
    expect(result.flightStatus).toBe(200);
    expect(result.continuationStatus).toBe(200);
    expect(result.fallbackResumeBody).toContain("<strong>FallbackUser</strong>");
    expect(result.publicShell).toContain("public:");
    expect(result.publicShell).not.toContain("Charlie");
    expect(result.continuationBody).toContain("Charlie");
    expect(result.continuationBody).not.toContain("<!DOCTYPE");
    expect(result.invalidStatus).toBe(403);
    expect(result.wrongBuildStatus).toBe(409);
    expect(result.flightBody).toContain("Flight article");
    expect(result.flightDataStatus).toBe(200);
    expect(result.apiStatus).toBe(200);
    expect(result.renderer).toBe("function");
    expect(result.tagged).toBe("/blog/tagged,specific");
    expect(result.untagged).toBe("/blog/untagged");
    expect(result.apiBody).toBe("user hydrate");
    expect(result.injectedBody).toBe("user hydrate");
    expect(result.dataCacheControl).toBe(
      "public, max-age=0, must-revalidate, s-maxage=31536000"
    );
    // Vercel's cache reads these directives, and strips them before the browser.
    expect(result.isrCacheControl).toBe(
      "public, max-age=0, s-maxage=90, stale-while-revalidate=90"
    );
    expect(result.isrCdnCacheControl).toBeNull();
    expect(result.dataTag).toBe("/");
    expect(result.serverTiming).toContain("furin_module_init;dur=");
    expect(result.serverTiming).toContain("furin_server_init;dur=");
    expect(result.serverTiming).toContain("furin_handler;dur=");
    expect(result.invalidationBody).toBe("invalidated");
    expect(result.pendingCount).toBeGreaterThanOrEqual(2);
    expect(result.purged).toEqual([["news%2Cworld"], ["/"]]);
    expect(result.registeredTags).toContainEqual(["/news", "news%2Cworld"]);
    expect(result.expiredTags).toEqual([["news,world"], ["/"]]);
    expect(result.accountFirstBody).toContain("alice");
    expect(result.accountSecondBody).toContain("bob");
    expect(result.accountSecondBody).not.toContain("alice");
    expect(result.accountFirstBody).toContain("public:<!-- -->1");
    expect(result.accountSecondBody).toContain("public:<!-- -->1");
    expect(result.accountDataCount).toBe(1);
    expect(result.accountAfterPurgeBody).toContain("public:<!-- -->2");
    expect(result.accountCacheControl).toBe("private, no-store");
    expect(result.accountDataCacheControl).toBe("private, no-store");
    expect(result.ssgTag).toBe("/");
    expect(result.ssgFirstBody).toContain('"renderCount":1');
    expect(result.ssgSecondBody).toContain('"renderCount":2');
    expect(result.offersBody).toContain("SALE");
    expect(result.isrTag).toBe("/news,news%2Cworld");
    expect(result.tagInvalidationBody).toBe("tag invalidated");
    expect(result.isrFirstBody).toContain('"renderCount":1');
    expect(result.isrSecondBody).toContain('"renderCount":2');
  });
});
