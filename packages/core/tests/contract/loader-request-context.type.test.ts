// biome-ignore-all lint/suspicious/noUnusedExpressions: compile-time public contract assertions.
import { expectTypeOf, test } from "bun:test";
import type { Elysia } from "elysia";
import type { RegisteredRequestContext } from "../../src/define-route.ts";

/**
 * Type-only: `defineRoute` is a `declare const` so `furin.ts` is never loaded
 * (see define-route-conflicts.test.ts). Assertions run through `bun check`.
 */
declare const defineRootRoute: typeof import("../../src/furin.ts").defineRootRoute;
declare const defineRoute: typeof import("../../src/furin.ts").defineRoute;

declare function currentUser(): { id: string };
const createApp = (base: Elysia) =>
  base
    .decorate("db", { query: (sql: string) => sql })
    .state("visits", 0)
    .derive("global", () => ({ user: currentUser() }));
declare const app: ReturnType<typeof createApp>;

test("an SSR loader reads the registered app's derive, decorate and store", () => {
  type Context = RegisteredRequestContext<{ app: typeof app }>;
  expectTypeOf<Context["user"]>().toEqualTypeOf<{ id: string }>();
  expectTypeOf<Context["db"]>().toEqualTypeOf<{ query: (sql: string) => string }>();
  expectTypeOf<Context["store"]>().toEqualTypeOf<{ visits: number }>();
  expectTypeOf<Context>().toHaveProperty("request");
});

test("without a registered app the context has no application fields", () => {
  type Context = RegisteredRequestContext<NonNullable<unknown>>;
  expectTypeOf<Context>().not.toHaveProperty("user");
  expectTypeOf<Context>().toHaveProperty("redirect");
});

// Never called: `defineRoute` only exists for the type checker.
const contextKeyLayouts = () => {
  defineRootRoute()
    .config({ mode: "ssr" })
    .loader(() => ({ status: "active" }))
    // @ts-expect-error `status` would read Elysia's status() in child SSR loaders
    .layout(({ children }) => children);
  defineRoute("/context-keys")
    .config({ mode: "ssr" })
    .loader(() => ({ headers: ["x"] }))
    // @ts-expect-error `headers` would read the request headers in child SSR loaders
    .layout(({ children }) => children);
  // Passing a context value through unchanged reads the same value either way.
  defineRoute("/context-keys/pass-through")
    .config({ mode: "ssr" })
    .loader(({ request }) => ({ request }))
    .layout(({ children }) => children);
  // A page has no child loader: its fields shadow nothing.
  defineRoute("/context-keys/page")
    .config({ mode: "ssr" })
    .loader(() => ({ status: "active" }))
    .page(({ status }) => status);
};

test("a layout loader field that cannot hold its Elysia context value is a compile error", () => {
  expectTypeOf(contextKeyLayouts).toBeFunction();
});
