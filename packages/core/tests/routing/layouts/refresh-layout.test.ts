import { describe, expect, test } from "bun:test";
import type { RuntimeRoute } from "../../../src/client/internal/runtime-types.ts";
import { defineRootRoute } from "../../../src/furin.ts";
import type { CompiledModule } from "../../../src/server/internal.ts";
import { buildRouteChain } from "../../../src/server/router/defined-route.ts";
import { importCurrentLayouts } from "../../../src/server/router/hmr.ts";
import { collectRouteChainFromRoute } from "../../../src/shared/utils/index.ts";

const BOARD_LAYOUT = "/pages/board/route.tsx";
const ROOT: RuntimeRoute = { __type: "FURIN_ROUTE", layout: () => "root" };
const PAGE = defineRootRoute()
  .config({ mode: "ssr" })
  .page(() => null);

function layoutModule(layout: () => string) {
  return { route: defineRootRoute().config({ mode: "ssr" }).layout(layout) };
}

async function currentChain(
  layoutPaths: string[],
  importFn: (specifier: string) => Promise<CompiledModule>
): Promise<RuntimeRoute[]> {
  const layouts = await importCurrentLayouts(layoutPaths, importFn);
  const page = layouts && buildRouteChain(ROOT, layouts, PAGE);
  if (!page) {
    throw new Error("expected a page");
  }
  return collectRouteChainFromRoute(page._route);
}

describe("importCurrentLayouts", () => {
  test("builds the chain from the re-imported layout", async () => {
    const chain = await currentChain([BOARD_LAYOUT], (specifier) =>
      Promise.resolve(specifier.includes(BOARD_LAYOUT) ? layoutModule(() => "new") : {})
    );

    expect((chain[0] as Required<RuntimeRoute>).layout({} as never)).toBe("root");
    expect((chain[1] as Required<RuntimeRoute>).layout({} as never)).toBe("new");
  });

  test("carries the re-imported layout's loader", async () => {
    const newLoader = () => ({ new: true });

    const chain = await currentChain([BOARD_LAYOUT], () =>
      Promise.resolve({
        route: defineRootRoute()
          .config({ mode: "ssr" })
          .loader(newLoader)
          .layout(({ children }) => children),
      })
    );

    expect((chain[1] as Required<RuntimeRoute>).loader).toBe(newLoader);
  });

  test("carries TanStack-style boundaries on the layout entry", async () => {
    const BoardError = () => null;
    const BoardNotFound = () => null;

    const chain = await currentChain([BOARD_LAYOUT], () =>
      Promise.resolve({
        route: defineRootRoute()
          .config({ mode: "ssr" })
          .error(BoardError)
          .notFound(BoardNotFound)
          .layout(({ children }) => children),
      })
    );

    expect(chain[1]?.errorComponent).toBe(BoardError);
    expect(chain[1]?.notFoundComponent).toBe(BoardNotFound);
  });

  test("rejects with the layout export contract while the layout has no layout terminal", async () => {
    const importFn = () =>
      Promise.resolve({
        route: defineRootRoute()
          .config({ mode: "ssr" })
          .page(() => null),
      });

    const failure = await importCurrentLayouts([BOARD_LAYOUT], importFn).catch(
      (error: unknown) => error
    );

    expect(String((failure as Error).cause)).toContain(
      `${BOARD_LAYOUT}: a layout file must export \`route = defineRoute(id)`
    );
    expect(Reflect.get((failure as Error).cause as Error, "furinPosition")).toEqual({
      column: 1,
      file: BOARD_LAYOUT,
      line: 1,
    });
  });

  test("drops a loader the layout no longer exports", async () => {
    const chain = await currentChain([BOARD_LAYOUT], () =>
      Promise.resolve({
        route: defineRootRoute()
          .config({ mode: "ssr" })
          .layout(({ children }) => children),
      })
    );

    expect((chain[1] as RuntimeRoute | undefined)?.loader).toBeUndefined();
  });

  test("a layout deleted since the scan leaves the scanned chain in place", async () => {
    const importFn = () => Promise.reject(new Error("Module not found"));

    await expect(importCurrentLayouts([BOARD_LAYOUT], importFn)).resolves.toBeUndefined();
  });

  test("re-throws non-not-found import errors", async () => {
    const importFn = () => Promise.reject(new Error("Unexpected syntax error"));

    await expect(importCurrentLayouts([BOARD_LAYOUT], importFn)).rejects.toThrow(
      "Unexpected syntax error"
    );
  });

  test("layout i becomes chain[i + 1], whatever the files' directories", async () => {
    // TanStack: a pathless `_auth.tsx` and a flat `posts.tsx` wrap pages
    // outside their own directory, so position in layoutPaths is the only link.
    const layouts: { [path: string]: () => string } = {
      "/pages/_auth.tsx": () => "new-auth",
      "/pages/_auth/posts.tsx": () => "new-posts",
    };

    const chain = await currentChain(Object.keys(layouts), (specifier) => {
      const path = Object.keys(layouts).find((candidate) => specifier.startsWith(candidate));
      return Promise.resolve(path ? layoutModule(layouts[path] as () => string) : {});
    });

    expect(
      chain.slice(0, -1).map((entry) => (entry as Required<RuntimeRoute>).layout({} as never))
    ).toEqual(["root", "new-auth", "new-posts"]);
  });
});
