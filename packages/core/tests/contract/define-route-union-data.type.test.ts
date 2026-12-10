// biome-ignore-all lint/suspicious/noUnusedExpressions: expect-type assertions are compile-time only

import { describe, expectTypeOf as expectTypeOfInBun, test } from "bun:test";
import { expectTypeOf } from "expect-type";

/**
 * A loader returning a discriminated union keeps the discrimination in its
 * own head/page and in every child that reads it as parent data.
 * Type-only file (see define-route-conflicts.test.ts).
 */

declare const defineRoute: typeof import("../../src/furin.ts").defineRoute;
declare const defineRootRoute: typeof import("../../src/furin.ts").defineRootRoute;

type Product = { kind: "BUNDLE"; pack: { id: string } } | { kind: "SINGLE"; comments: string[] };
declare const loadProduct: () => Promise<Product>;

const createRoot = () =>
  defineRootRoute()
    .config({ mode: "ssr" })
    .loader(() => ({ site: "Furin" }))
    .layout(({ children }) => children);
declare const root: ReturnType<typeof createRoot>;

const createProductLayout = () =>
  defineRoute("/union/[slug]/_route")
    .config({ mode: "isr", revalidate: 60 })
    .loader(loadProduct)
    .layout(({ children }) => children);
declare const productLayout: ReturnType<typeof createProductLayout>;

const createSsrProductLayout = () =>
  defineRoute("/union-ssr/[slug]/_route")
    .config({ mode: "ssr" })
    .loader(loadProduct)
    .layout(({ children }) => children);
declare const ssrProductLayout: ReturnType<typeof createSsrProductLayout>;

declare module "@teyik0/furin/routes" {
  interface FileRoutes {
    "/union-ssr/[slug]/_route": {
      kind: "layout";
      parent: typeof root;
      pathParams: { slug: string };
    };
    "/union-ssr/[slug]/reviews": {
      kind: "page";
      parent: typeof ssrProductLayout;
      pathParams: { slug: string };
    };
    "/union/[slug]": {
      kind: "page";
      parent: typeof root;
      pathParams: { slug: string };
    };
    "/union/[slug]/_route": {
      kind: "layout";
      parent: typeof root;
      pathParams: { slug: string };
    };
    "/union/[slug]/conflict": {
      kind: "page";
      parent: typeof productLayout;
      pathParams: { slug: string };
    };
    "/union/[slug]/reviews": {
      kind: "page";
      parent: typeof productLayout;
      pathParams: { slug: string };
    };
  }
}

const assertOwnLoaderUnion = () => {
  const page = defineRoute("/union/[slug]")
    .config({ mode: "ssr" })
    .loader(loadProduct)
    .head((context) => {
      expectTypeOf(context.site).toEqualTypeOf<string>();
      return { meta: [{ title: context.kind === "BUNDLE" ? context.pack.id : "single" }] };
    })
    .page((props) => {
      expectTypeOf(props.site).toEqualTypeOf<string>();
      if (props.kind === "BUNDLE") {
        expectTypeOf(props.pack).toEqualTypeOf<{ id: string }>();
        return props.pack.id;
      }
      expectTypeOf(props.comments).toEqualTypeOf<string[]>();
      return props.comments.length;
    });
  expectTypeOf(page).not.toBeNever();
};

const assertParentLoaderUnion = () => {
  const reviews = defineRoute("/union/[slug]/reviews")
    .config({ mode: "ssr" })
    .loader((context) => {
      expectTypeOf<Awaited<typeof context.kind>>().toEqualTypeOf<"BUNDLE" | "SINGLE">();
      return { rating: 5 };
    })
    .head((context) => ({
      meta: [{ title: context.kind === "BUNDLE" ? context.pack.id : "single" }],
    }))
    .page((props) => {
      expectTypeOf(props.rating).toEqualTypeOf<number>();
      expectTypeOf(props.site).toEqualTypeOf<string>();
      return props.kind === "BUNDLE" ? props.pack.id : props.comments.length;
    });
  expectTypeOf(reviews).not.toBeNever();

  const ssrReviews = defineRoute("/union-ssr/[slug]/reviews")
    .config({ mode: "ssr" })
    .head((context) => ({
      meta: [{ title: context.kind === "BUNDLE" ? context.pack.id : "single" }],
    }))
    .page((props) => (props.kind === "BUNDLE" ? props.pack.id : props.comments.length));
  expectTypeOf(ssrReviews).not.toBeNever();
};

const assertParentUnionConflict = () => {
  const conflict = defineRoute("/union/[slug]/conflict")
    .config({ mode: "ssr" })
    .loader(() => ({ kind: 42 }))
    .page(({ kind: conflictedKind }) => {
      // @ts-expect-error — `kind` is the branded conflict marker: the child
      // loader's `number` overwrites every variant of the parent union.
      const kind: number = conflictedKind;
      return kind;
    });
  expectTypeOf(conflict).not.toBeNever();
};

describe("defineRoute discriminated-union loader data", () => {
  test("keeps the union discriminable in the route and its children", () => {
    expectTypeOfInBun(assertOwnLoaderUnion).toBeFunction();
    expectTypeOfInBun(assertParentLoaderUnion).toBeFunction();
    expectTypeOfInBun(assertParentUnionConflict).toBeFunction();
  });
});
