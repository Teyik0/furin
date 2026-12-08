import { afterEach, beforeEach, expect, test } from "bun:test";
import { t } from "elysia";
import { defineRootRoute, defineRoute, HeadContent, Scripts } from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionApp } from "../../support/production-app.ts";

let previousDevMode: boolean;
beforeEach(() => {
  previousDevMode = IS_DEV;
  __setDevMode(false);
});
afterEach(() => {
  __resetCacheState();
  __resetCompileContext();
  __setDevMode(previousDevMode);
});

const root = defineRootRoute()
  .config({ mode: "ssg" })
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  ));

function blogRoute(mode: "isr" | "ssg", dynamicParams: boolean | undefined, loaded: string[]) {
  const config =
    mode === "isr"
      ? { dynamicParams, mode, params: t.Object({ slug: t.String() }), revalidate: 60 }
      : { dynamicParams, mode, params: t.Object({ slug: t.String() }) };
  return defineRoute("/blog/:slug")
    .config(config)
    .staticParams(() => [{ slug: "hello" }])
    .loader(({ params }) => {
      loaded.push(params.slug);
      return { slug: params.slug };
    })
    .notFound(() => <main>no such post</main>)
    .page(({ slug }) => <main>{`post ${slug}`}</main>);
}

async function mountBlog(mode: "isr" | "ssg", dynamicParams: boolean | undefined) {
  const loaded: string[] = [];
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/blog/:slug", route: blogRoute(mode, dynamicParams, loaded) }],
    root,
  });
  return { app, loaded };
}

test("dynamicParams: false answers an unknown SSG param with the not-found boundary, running no loader", async () => {
  const { app, loaded } = await mountBlog("ssg", false);

  const unknown = await app.handle(new Request("http://localhost/blog/random"));

  expect(unknown.status).toBe(404);
  expect(await unknown.text()).toContain("no such post");
  expect(loaded).not.toContain("random");

  const known = await app.handle(new Request("http://localhost/blog/hello"));
  expect(known.status).toBe(200);
  expect(await known.text()).toContain("post hello");
});

test("dynamicParams: false answers unknown-param navigation data with a not-found payload nobody caches", async () => {
  const { app, loaded } = await mountBlog("isr", false);

  const data = await app.handle(new Request("http://localhost/blog/random?_furin=data"));
  const document = await app.handle(new Request("http://localhost/blog/random"));

  expect(await data.text()).toContain("notFound");
  expect(data.headers.get("cache-control")).toBe("private, no-store");
  expect(document.status).toBe(404);
  expect(document.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate");
  expect(loaded).not.toContain("random");
});

test.each([undefined, true])(
  "with dynamicParams %p an SSG route still renders and caches a param staticParams() did not return",
  async (dynamicParams) => {
    const { app, loaded } = await mountBlog("ssg", dynamicParams);

    const response = await app.handle(new Request("http://localhost/blog/random"));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("post random");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=0, must-revalidate, s-maxage=31536000"
    );
    expect(loaded).toEqual(["random"]);
  }
);

test("dynamicParams: false keeps serving and caching an ISR route's known paths", async () => {
  const { app, loaded } = await mountBlog("isr", false);

  const first = await app.handle(new Request("http://localhost/blog/hello"));
  const second = await app.handle(new Request("http://localhost/blog/hello"));

  expect(first.status).toBe(200);
  expect(await second.text()).toContain("post hello");
  expect(second.headers.get("cache-control")).toContain("s-maxage=60");
  expect(loaded).toEqual(["hello"]);
});

test("dynamicParams: false accepts a staticParams() value holding a slash at its encoded URL", async () => {
  const route = defineRoute("/item/:id")
    .config({ dynamicParams: false, mode: "ssg", params: t.Object({ id: t.String() }) })
    .staticParams(() => [{ id: "a/b" }])
    .notFound(() => <main>no such item</main>)
    .page(() => <main>item</main>);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/item/:id", route }],
    root,
  });

  const response = await app.handle(new Request("http://localhost/item/a%2Fb"));

  expect(response.status).toBe(200);
  expect(await response.text()).toContain("item");
});
