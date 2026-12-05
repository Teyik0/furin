// biome-ignore-all lint/suspicious/noUnusedExpressions: expect-type assertions are compile-time only

import { describe, expectTypeOf as expectTypeOfInBun, test } from "bun:test";
import { expectTypeOf } from "expect-type";

/**
 * `head()` is accepted on the root route and on layouts with the context that
 * segment can know: its params, query, and its own and its ancestors' loader
 * data. Type-only file (see define-route-conflicts.test.ts).
 */

declare const defineRoute: typeof import("../../src/furin.ts").defineRoute;
declare const defineRootRoute: typeof import("../../src/furin.ts").defineRootRoute;
declare const t: typeof import("elysia").t;

const createRoot = () =>
  defineRootRoute()
    .config({ mode: "ssg", query: t.Object({ lang: t.Optional(t.String()) }) })
    .loader(() => ({ site: "Furin" }))
    .head(({ path, query, site }) => {
      expectTypeOf(path).toEqualTypeOf<string>();
      expectTypeOf(query).toEqualTypeOf<{ lang?: string }>();
      expectTypeOf(site).toEqualTypeOf<string>();
      return { meta: [{ title: site }] };
    })
    .layout(({ children }) => children);
declare const root: ReturnType<typeof createRoot>;

const createDocsLayout = () =>
  defineRoute("/route-head/$section")
    .config({ mode: "ssg", params: t.Object({ section: t.String() }) })
    .loader(() => ({ sectionTitle: "Docs" }))
    .head(({ params, query, sectionTitle, site }) => {
      expectTypeOf(params).toEqualTypeOf<{ section: string }>();
      expectTypeOf(query).toEqualTypeOf<{ lang?: string }>();
      expectTypeOf(sectionTitle).toEqualTypeOf<string>();
      expectTypeOf(site).toEqualTypeOf<string>();
      return { meta: [{ content: "noindex", name: "robots" }] };
    })
    .layout(({ children }) => children);
declare const docsLayout: ReturnType<typeof createDocsLayout>;

declare module "@teyik0/furin/routes" {
  interface FileRoutes {
    "/route-head/$section": {
      kind: "layout";
      parent: typeof root;
      pathParams: { section: string };
    };
    "/route-head/$section/": {
      kind: "page";
      parent: typeof docsLayout;
      pathParams: { section: string };
    };
  }
}

const assertLayoutHeads = () => {
  const headless = defineRootRoute()
    .config({ mode: "ssr" })
    .head(() => ({ meta: [{ title: "Site" }] }));
  expectTypeOf<keyof typeof headless>().toEqualTypeOf<
    "error" | "layout" | "notFound" | "page" | "pending"
  >();

  const page = defineRoute("/route-head/$section/")
    .config({ mode: "ssg" })
    .loader(() => ({ pageTitle: "Intro" }))
    .head(({ pageTitle, params, sectionTitle, site }) => {
      expectTypeOf(params).toEqualTypeOf<{ section: string }>();
      return { meta: [{ title: `${pageTitle} | ${sectionTitle} | ${site}` }] };
    })
    .page(() => null);
  expectTypeOf(page).not.toBeNever();

  defineRoute("/route-head/$section")
    .config({ mode: "ssg" })
    .head(() => ({}))
    // @ts-expect-error a headed layout route still finishes with layout().
    .page(() => null);
  defineRoute("/route-head/$section/")
    .config({ mode: "ssg" })
    .head(() => ({}))
    // @ts-expect-error a headed page route still finishes with page().
    .layout(({ children }) => children);
};

describe("head() on the root route and layouts", () => {
  test("receives the segment's params, query and own plus ancestor loader data", () => {
    expectTypeOfInBun(assertLayoutHeads).toBeFunction();
  });
});
