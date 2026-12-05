/**
 * segmentBoundaries — where a route's `.error()` / `.notFound()` / `.pending()`
 * lands in the chain a page renders through, in both routing styles.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanPages } from "../../../src/server/router/discovery.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";

const BARE_DIR = join(import.meta.dirname, "../../fixtures/pages/default");
const furin = JSON.stringify(join(import.meta.dirname, "../../../src/furin.ts"));

const SOURCES = {
  board: `import { defineRoute } from ${furin};
export const BoardNotFound = () => null;
export const route = defineRoute("/board").config({ mode: "ssr" }).notFound(BoardNotFound).layout(({ children }) => children);`,
  detail: `import { defineRoute } from ${furin};
export const PageError = () => null;
export const Loading = () => null;
export const route = defineRoute("/board/$id/").config({ mode: "ssr" }).error(PageError).pending(Loading, { minMs: undefined, ms: 200 }).page(() => null);`,
  home: `import { defineRoute } from ${furin};
export const route = defineRoute("/").config({ mode: "ssr" }).page(() => null);`,
  root: `import { defineRootRoute } from ${furin};
export const RootError = () => null;
export const route = defineRootRoute().config({ mode: "ssr" }).error(RootError).layout(({ children }) => children);`,
};

const FILES = {
  nextjs: {
    board: "board/layout.tsx",
    detail: "board/[id]/page.tsx",
    home: "page.tsx",
    root: "layout.tsx",
  },
  tanstack: {
    board: "board/route.tsx",
    detail: "board/$id/index.tsx",
    home: "index.tsx",
    root: "__root.tsx",
  },
};

test("routes without .error() / .notFound() / .pending() have no boundaries", async () => {
  const { routes } = await scanPages({ pagesDir: BARE_DIR, prefix: "", style: "tanstack" });
  for (const r of routes) {
    expect(r.segmentBoundaries).toEqual([]);
  }
});

describe.each(["nextjs", "tanstack"] as const)("segmentBoundaries — %s style", (style) => {
  test("a route's boundary renders in its parent's outlet; the root's is the root boundary", async () => {
    const pagesDir = mkdtempSync(join(tmpdir(), "furin-route-boundaries-")).replaceAll("\\", "/");
    const initialDevMode = IS_DEV;
    __setDevMode(false);
    try {
      const files = FILES[style];
      for (const name of ["board", "detail", "home", "root"] as const) {
        mkdirSync(join(pagesDir, files[name], ".."), { recursive: true });
        writeFileSync(join(pagesDir, files[name]), SOURCES[name]);
      }
      const { root, routes } = await scanPages({ pagesDir, prefix: "", style });
      const rootModule = await import(`${pagesDir}/${files.root}`);
      const board = await import(`${pagesDir}/${files.board}`);
      const page = await import(`${pagesDir}/${files.detail}`);

      expect(root.error).toBe(rootModule.RootError);
      expect(root.notFound).toBeUndefined();

      const detail = routes.find((route) => route.pattern === "/board/:id");
      expect(detail?.segmentBoundaries).toEqual([
        {
          depth: 0,
          error: rootModule.RootError,
          errorPath: `${pagesDir}/${files.root}`,
          notFound: undefined,
          notFoundPath: undefined,
          path: pagesDir,
        },
        {
          depth: 0,
          error: undefined,
          errorPath: undefined,
          notFound: board.BoardNotFound,
          notFoundPath: `${pagesDir}/${files.board}`,
          path: `${pagesDir}/${files.board}`,
        },
        {
          depth: 1,
          error: page.PageError,
          errorPath: `${pagesDir}/${files.detail}`,
          notFound: undefined,
          notFoundPath: undefined,
          path: `${pagesDir}/${files.detail}`,
          pendingPath: `${pagesDir}/${files.detail}`,
        },
      ]);
      const home = routes.find((route) => route.pattern === "/");
      expect(home?.segmentBoundaries.map(({ depth, path }) => ({ depth, path }))).toEqual([
        { depth: 0, path: pagesDir },
      ]);
    } finally {
      __setDevMode(initialDevMode);
      rmSync(pagesDir, { force: true, recursive: true });
    }
  });
});
