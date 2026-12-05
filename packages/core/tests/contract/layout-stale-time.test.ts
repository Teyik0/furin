import { expect, test } from "bun:test";
import { defineRootRoute, defineRoute } from "../../src/furin.ts";

const root = defineRootRoute()
  .config({ mode: "ssr", staleTime: 30_000 })
  .layout(({ children }) => children);

declare module "@teyik0/furin/routes" {
  interface FileRoutes {
    "/stale-time": {
      kind: "layout";
      pattern: "/stale-time";
      parent: typeof root;
      pathParams: NonNullable<unknown>;
    };
    "/stale-time/page": {
      kind: "page";
      pattern: "/stale-time/page";
      parent: unknown;
      pathParams: NonNullable<unknown>;
    };
  }
}

function assertStaleTimeTypes() {
  defineRoute("/stale-time")
    .config({ mode: "ssr", staleTime: 30_000 })
    .layout(({ children }) => children);
  defineRoute("/stale-time").config({
    mode: "ssr",
    // @ts-expect-error staleTime is a number of milliseconds
    staleTime: "30s",
  });
  defineRoute("/stale-time/page").config({
    mode: "ssr",
    // @ts-expect-error staleTime belongs to layouts: a page reloads on every navigation
    staleTime: 30_000,
  });
}

test("layouts and the root accept staleTime; a page does not", () => {
  expect(assertStaleTimeTypes).toBeFunction();
});

test("staleTime is rejected where no navigation could keep the layout", () => {
  expect(() =>
    defineRoute("/stale-time").config({ mode: "isr", revalidate: 60, staleTime: 1 })
  ).toThrow(
    "[furin] staleTime keeps SSR layout data: SSG and ISR layouts already come from their cache."
  );
  expect(() => defineRoute("/stale-time").config({ mode: "ssr", staleTime: -1 })).toThrow(
    "[furin] staleTime must be a number of milliseconds, 0 or more."
  );
  expect(() =>
    defineRoute("/")
      .config({ mode: "ssr", staleTime: 1000 })
      .page(() => null)
  ).toThrow("[furin] staleTime belongs to layouts: a page reloads on every navigation.");
});
