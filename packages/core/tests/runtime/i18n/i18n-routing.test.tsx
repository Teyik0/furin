import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AnyElysia, Elysia, NotFound } from "elysia";
import { type FurinI18nOptions, furin, knownPagePaths, revalidateTag } from "../../../src/furin.ts";
import {
  __resetCacheState,
  waitForPendingISRRevalidations,
} from "../../../src/server/cache/index.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { collectPrerenders } from "../../../src/server/prerender.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, getLocale, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssg" })
  .notFound(() => <p>missing:{getLocale()}</p>)
  .layout(({ children, locale }) => (
    <html lang={locale}><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ));`,
  "index.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/")
  .config({ mode: "ssg" })
  .page(({ locale }) => <p>home:{locale}</p>);`,
  "about.tsx": `import { defineRoute, getLocale } from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
export const route = defineRoute("/about")
  .config({ mode: "ssr" })
  .loader(({ locale }) => ({ loaded: locale, ambient: getLocale() }))
  .page(({ loaded, ambient }) => (
    <p>about:{loaded}:{ambient}<Link to="/blog/hello">post</Link></p>
  ));`,
  "blog/$slug.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/blog/$slug")
  .config({ mode: "ssg", params: t.Object({ slug: t.String() }) })
  .staticParams(() => [{ slug: "hello" }])
  .loader(({ locale, params }) => ({ title: params.slug + "@" + locale }))
  .page(({ title }) => <p>post:{title}</p>);`,
  "docs/$slug.tsx": `import { defineRoute, getLocale } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/docs/$slug")
  .config({ mode: "ssg", dynamicParams: false, params: t.Object({ slug: t.String() }) })
  .staticParams(({ params }) => [
    { slug: "guide-" + (getLocale() === params.locale ? params.locale : "mismatch") },
  ])
  .page(({ params }) => <p>doc:{params.slug}</p>);`,
  "catalog/$id.tsx": `import { defineRoute } from "@teyik0/furin";
import { getRouteApi } from "@teyik0/furin/client";
import { useSearch } from "@teyik0/furin/search";
import { t } from "elysia";
const api = getRouteApi("/catalog/:id");
function Item() {
  const { title } = api.useLoaderData();
  const [search] = useSearch("/catalog/:id");
  return <p>{["item", title, search.sort].join(":")}</p>;
}
export const route = defineRoute("/catalog/$id")
  .config({
    mode: "ssr",
    params: t.Object({ id: t.String() }),
    query: t.Object({ sort: t.String() }),
  })
  .loader(({ params }) => ({ title: params.id }))
  .page(() => <Item />);`,
};

let live: { defaultLocale: string; locales: string[] } = { defaultLocale: "fr", locales: [] };
let resolveCalls = 0;
let hold: Promise<void> = Promise.resolve();
let onResolve: () => void = () => undefined;
const i18n: FurinI18nOptions = {
  locales: ["fr", "en", "de"],
  resolve: async () => {
    resolveCalls += 1;
    onResolve();
    const snapshot = { defaultLocale: live.defaultLocale, locales: [...live.locales] };
    await hold;
    return snapshot;
  },
  tags: ["locales"],
  origin: "https://shop.example",
};

const withApi = (app: AnyElysia) =>
  new Elysia()
    .get("/api/ping", () => "pong")
    .all("/relay/*", ({ path }) => `relayed:${path}`)
    .all("/mcp", ({ path }) => `relayed:${path}`)
    .get("/api/known", async () => (await knownPagePaths()).map(({ path }) => path).toSorted())
    .use(app);

// Production first: the development runtime registers a process-wide page plugin.
describe.each(["production", "development"] as const)("i18n routing (%s)", (mode) => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;
  const get = (path: string, headers?: HeadersInit) =>
    app.handle(new Request(`http://localhost${path}`, { headers }));

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "i18n-routing-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    if (mode === "development") {
      __setDevMode(true);
      app = withApi(new Elysia().use(await furin({ i18n, pagesDir, style: "tanstack" })));
    } else {
      __setDevMode(false);
      const mounted = await mountProductionPages(
        { pagesDir, prefix: "", style: "tanstack" },
        "test",
        undefined,
        i18n
      );
      app = withApi(mounted.app);
    }
  });

  beforeEach(async () => {
    live = { defaultLocale: "fr", locales: ["fr", "en"] };
    await revalidateTag("locales");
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

  test("serves each page under a live locale, which the loader, getLocale() and the root read", async () => {
    const response = await get("/en/about");

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("about:<!-- -->en<!-- -->:<!-- -->en");
  });

  test("links each page to its live translations, and x-default to the detecting URL, on i18n.origin", async () => {
    const html = await (await get("/en/about")).text();

    expect(html).toContain(
      '<link href="https://shop.example/fr/about" hrefLang="fr" rel="alternate"/>'
    );
    expect(html).toContain(
      '<link href="https://shop.example/en/about" hrefLang="en" rel="alternate"/>'
    );
    expect(html).toContain(
      '<link href="https://shop.example/about" hrefLang="x-default" rel="alternate"/>'
    );
    expect(html).not.toContain('hrefLang="de"');
  });

  test("keeps the current locale in the server-rendered links", async () => {
    const html = await (await get("/en/about")).text();

    expect(html).toContain('href="/en/blog/hello"');
  });

  test("renders useSearch() and getRouteApi() with generated keys, which leave out the locale", async () => {
    const response = await get("/en/catalog/42?sort=name");

    expect(await response.text()).toContain("<p>item:42:name</p>");
    expect(response.status).toBe(200);
  });

  test("keeps each staticParams page apart per locale", async () => {
    const [fr, en] = await Promise.all([get("/fr/blog/hello"), get("/en/blog/hello")]);

    expect(await fr.text()).toContain("post:<!-- -->hello@fr");
    expect(await en.text()).toContain("post:<!-- -->hello@en");
  });

  test("redirects a path without locale to the default locale, uncached", async () => {
    const redirects = [
      ["/", "/fr"],
      ["/about?x=1", "/fr/about?x=1"],
      ["/blog/hello", "/fr/blog/hello"],
    ] as const;
    const responses = await Promise.all(redirects.map(([path]) => get(path)));

    for (const [index, response] of responses.entries()) {
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(redirects[index]?.[1] ?? "");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("vary")).toBe("Cookie, Accept-Language");
    }
  });

  test("redirects a path without locale before a parent's own NotFound handler", async () => {
    const parent = new Elysia()
      .onError("global", NotFound, () => new Response("parent 404", { status: 404 }))
      .use(app);

    const responses = await Promise.all(
      ["/", "/about", "/blog/hello"].map((path) =>
        parent.handle(new Request(`http://localhost${path}`))
      )
    );

    expect(responses.map(({ status }) => status)).toEqual([307, 307, 307]);
    expect(responses.map(({ headers }) => headers.get("location"))).toEqual([
      "/fr",
      "/fr/about",
      "/fr/blog/hello",
    ]);
  });

  test.each([
    ["/%66r/about?tab=1", "/fr/about?tab=1"],
    ["/f%72", "/fr"],
  ])("redirects %s to the URL a parent's guard recognizes", async (path, location) => {
    const guarded = new Elysia()
      .onBeforeHandle("global", ({ path: requested }) =>
        requested.startsWith("/fr") ? new Response("denied", { status: 401 }) : undefined
      )
      .use(app);

    const response = await guarded.handle(new Request(`http://localhost${path}`));

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(location);
    expect((await guarded.handle(new Request(`http://localhost${location}`))).status).toBe(401);
  });

  test("detects the locale from the cookie, then Accept-Language", async () => {
    const byLanguage = await get("/about", { "accept-language": "de-DE, en-GB;q=0.9, fr;q=0.8" });
    expect(byLanguage.headers.get("location")).toBe("/en/about");

    const byCookie = await get("/about", {
      "accept-language": "en",
      cookie: "theme=dark; FURIN_LOCALE=fr",
    });
    expect(byCookie.headers.get("location")).toBe("/fr/about");
  });

  test("answers an uncached 404 under an offline locale, which can go live later", async () => {
    const response = await get("/de/about");

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    // The URL's locale, as useLocale() reads it after hydration.
    expect(await response.text()).toContain("missing:<!-- -->de");
  });

  test("ignores a malformed locale cookie", async () => {
    const response = await get("/about", { cookie: "FURIN_LOCALE=%" });

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/fr/about");
  });

  test("does not cache a locale list that revalidateTag() overtook", async () => {
    const started = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    onResolve = () => started.resolve(undefined);
    hold = gate.promise;
    const stale = get("/de/about");
    await started.promise;
    live = { defaultLocale: "fr", locales: ["fr", "en", "de"] };
    await revalidateTag("locales");
    onResolve = () => undefined;
    hold = Promise.resolve();
    gate.resolve(undefined);

    expect((await stale).status).toBe(404);
    expect((await get("/de/about")).status).toBe(200);
  });

  test("leaves Elysia routes outside the pages alone", async () => {
    const response = await get("/api/ping");

    expect(await response.text()).toBe("pong");
  });

  test("leaves an .all() route alone when its path has the shape of a page", async () => {
    const paths = ["/relay/about", "/relay/blog/hello", "/mcp"];
    const bodies = await Promise.all(paths.map(async (path) => (await get(path)).text()));

    expect(bodies).toEqual(paths.map((path) => `relayed:${path}`));
  });

  test("resolves the live locales once, until revalidateTag() of an i18n tag", async () => {
    const calls = resolveCalls;
    await get("/fr/about");
    await get("/en/about");
    expect(resolveCalls).toBe(calls + 1);

    live = { defaultLocale: "en", locales: ["en", "de"] };
    expect((await get("/de/about")).status).toBe(404);

    await revalidateTag("locales");
    expect((await get("/de/about")).status).toBe(200);
    expect((await get("/fr/about")).status).toBe(404);
    expect((await get("/about")).headers.get("location")).toBe("/en/about");
  });

  test("never reads the live locales again by time alone without i18n.revalidate", async () => {
    await get("/fr/about");
    const calls = resolveCalls;
    live = { defaultLocale: "fr", locales: ["fr", "en", "de"] };
    setSystemTime(new Date(Date.now() + 365 * 24 * 3600 * 1000));
    try {
      expect((await get("/de/about")).status).toBe(404);
      await waitForPendingISRRevalidations();
      expect((await get("/de/about")).status).toBe(404);
      expect(resolveCalls).toBe(calls);
    } finally {
      setSystemTime();
    }
  });

  test("knows each static page and staticParams() path once per live locale", async () => {
    const paths = (await (await get("/api/known")).json()) as string[];

    expect(paths).toEqual([
      "/en",
      "/en/about",
      "/en/blog/hello",
      "/en/docs/guide-en",
      "/fr",
      "/fr/about",
      "/fr/blog/hello",
      "/fr/docs/guide-fr",
    ]);
  });

  test("drops the cached SSG pages of a locale revalidateTag() takes offline", async () => {
    expect((await get("/en/blog/hello")).status).toBe(200);

    live = { defaultLocale: "fr", locales: ["fr"] };
    await revalidateTag("locales");

    expect((await get("/en/blog/hello")).status).toBe(404);
    expect((await get("/fr/blog/hello")).status).toBe(200);
  });

  test("limits dynamicParams: false to the page params, never to a locale gone live later", async () => {
    expect((await get("/fr/docs/guide-fr")).status).toBe(200);
    expect((await get("/fr/docs/unknown")).status).toBe(404);

    live = { defaultLocale: "fr", locales: ["fr", "en", "de"] };
    await revalidateTag("locales");

    expect((await get("/de/docs/guide-fr")).status).toBe(200);
  });
});

describe("i18n build prerender", () => {
  let pagesDir: string;
  let originalDevMode: boolean;

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    __setDevMode(false);
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "i18n-prerender-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    live = { defaultLocale: "fr", locales: ["fr", "en"] };
    await mountProductionPages(
      { pagesDir, prefix: "", style: "tanstack" },
      "test",
      undefined,
      i18n
    );
    await revalidateTag("locales");
  });

  afterAll(() => {
    __resetCacheState();
    __resetCompileContext();
    __clearInstanceRegistry();
    __setDevMode(originalDevMode);
    rmSync(pagesDir, { force: true, recursive: true });
  });

  test("renders every SSG staticParams page once per live locale, tagged with the i18n tags", async () => {
    const [prerender] = await collectPrerenders(true);

    const ssg = prerender?.ssg ?? {};
    expect(Object.keys(ssg).toSorted()).toEqual([
      "/en/blog/hello",
      "/en/docs/guide-en",
      "/fr/blog/hello",
      "/fr/docs/guide-fr",
    ]);
    // Serialized first: Bun's toMatchObject can leave its matchers in the received object.
    expect(JSON.stringify(ssg)).toContain("post:<!-- -->hello@en");
    expect(ssg).toMatchObject({
      "/en/blog/hello": { html: expect.stringContaining('<html lang="en">') },
      "/fr/blog/hello": { tags: expect.arrayContaining(["locales"]) },
    });
    expect(prerender?.paths.map(({ path }) => path).toSorted()).toEqual([
      "/en",
      "/en/blog/hello",
      "/en/docs/guide-en",
      "/fr",
      "/fr/blog/hello",
      "/fr/docs/guide-fr",
    ]);
  });
});
