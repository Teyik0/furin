import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeRoute } from "../../../src/client/internal/runtime-types.ts";
import { scanPages } from "../../../src/server/router/discovery.ts";
import { resolveCurrentDevRoute } from "../../../src/server/router/hmr.ts";

const furinEntry = JSON.stringify(join(import.meta.dir, "../../../src/furin.ts"));
const pagesDir = mkdtempSync(join(tmpdir(), "furin-current-dev-route-chain-"));
const rootPath = join(pagesDir, "layout.tsx");
const layoutPath = join(pagesDir, "board", "layout.tsx");
const pagePath = join(pagesDir, "board", "page.tsx");

afterAll(() => {
  rmSync(pagesDir, { force: true, recursive: true });
});

function writeRoot(title: string): void {
  writeFileSync(
    rootPath,
    `import { defineRootRoute } from ${furinEntry};
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: ${JSON.stringify(title)} }] }))
  .layout(({ children }) => ${JSON.stringify(title)});`
  );
}

function writeLayout(title: string): void {
  writeFileSync(
    layoutPath,
    `import { defineRoute } from ${furinEntry};
export const route = defineRoute("/board")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: ${JSON.stringify(title)} }] }))
  .layout(({ children }) => ${JSON.stringify(title)});`
  );
}

function rendered(entry: RuntimeRoute | undefined): unknown {
  return {
    head: entry?.head?.({} as never),
    layout: entry?.layout?.({} as never),
  };
}

test("a request between a save and the rescan sees the saved root and layouts", async () => {
  mkdirSync(join(pagesDir, "board"), { recursive: true });
  writeRoot("root-v1");
  writeLayout("board-v1");
  writeFileSync(
    pagePath,
    `import { defineRoute } from ${furinEntry};
export const route = defineRoute("/board/").config({ mode: "ssr" }).page(() => null);`
  );
  const { root, routes } = await scanPages({ pagesDir, prefix: "", style: "nextjs" });
  const route = routes.find(({ pattern }) => pattern === "/board");
  if (!route) {
    throw new Error("missing /board");
  }
  const [, scannedLayout] = route.routeChain;

  writeRoot("root-v2");
  writeLayout("board-v2");
  const current = await resolveCurrentDevRoute(route, root);

  expect(rendered(current.route.routeChain[0])).toEqual({
    head: { meta: [{ title: "root-v2" }] },
    layout: "root-v2",
  });
  expect(rendered(current.route.routeChain[1])).toEqual({
    head: { meta: [{ title: "board-v2" }] },
    layout: "board-v2",
  });
  // The scanned snapshot stays as scanned until the rescan replaces it.
  expect(route.routeChain[1]).toBe(scannedLayout);
  expect(rendered(route.routeChain[1])).toEqual({
    head: { meta: [{ title: "board-v1" }] },
    layout: "board-v1",
  });

  // A layout deleted since the scan keeps its scanned entry until the rescan.
  rmSync(layoutPath);
  const afterDelete = await resolveCurrentDevRoute(route, root);
  expect(afterDelete.route.routeChain).toHaveLength(3);
  expect(rendered(afterDelete.route.routeChain[1])).toEqual({
    head: { meta: [{ title: "board-v1" }] },
    layout: "board-v1",
  });
});
