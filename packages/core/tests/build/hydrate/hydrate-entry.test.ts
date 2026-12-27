/**
 * Tests of the generated hydration entry: its imports, its client route table
 * and its `import.meta.hot` wiring. The fixed hydration code it calls is
 * covered by tests/client/hydration/hydrate-app.test.tsx.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildClient } from "../../../src/build/client.ts";
import { generateHydrateEntry } from "../../../src/build/hydrate.ts";
import { scanPages } from "../../../src/server/router/discovery.ts";
import type { ResolvedRoute } from "../../../src/server/router/types.ts";
import { createTmpApp } from "../../support/app-fixtures.ts";
import { runProcess } from "../../support/process.ts";

// ── Minimal stub ──────────────────────────────────────────────────────────────

function makeRoute(pattern: string, filePath: string): ResolvedRoute {
  return {
    mode: "ssg",
    page: {
      _route: { __type: "FURIN_ROUTE" },
      component: () => null,
    },
    path: filePath,
    pattern,
  } as unknown as ResolvedRoute;
}

const ROUTES = [makeRoute("/", "/app/src/pages/index.tsx")];
const ROOT = "/app/src/pages/root.tsx";


describe("generateHydrateEntry", () => {
  test("generates valid source for quoted route filenames and patterns", () => {
    const code = generateHydrateEntry([
      { ...makeRoute('/say"hi', '/app/pages/say"hi.tsx'),
        routeChain: [{ __type: "FURIN_ROUTE", sourcePath: '/app/pages/layout"name/_route.tsx', layout: () => null }] } as ResolvedRoute,
    ], '/app/pages/root"layout.tsx', "", false, false);
    expect(() => new Bun.Transpiler({ loader: "tsx" }).transformSync(code)).not.toThrow();
  });
  test("forwards the imported page's remount dependencies into the client route", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "", false, false);

    expect(code).toContain("remountDeps: __furin_page_route.remountDeps");
  });

  test("imports the hydration runtime via package specifier so client links share one RouterContext", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "", false, false);
    expect(code).toContain('import { devHydration, hydrateApp } from "@teyik0/furin/client/internal";');
    expect(code).toContain("dev: import.meta.hot ? devHydration : undefined");
    expect(code).toContain('import { hydrateRoot } from "react-dom/client";');
    expect(code).not.toContain("/packages/core/src/client/");
  });

  test("emits query defaults into client route metadata", () => {
    const route = {
      ...makeRoute("/products", "/app/src/pages/products.tsx"),
      routeChain: [
        {
          __type: "FURIN_ROUTE" as const,
          query: {
            properties: { page: { default: 1, type: "number" } },
            type: "object",
          },
        },
      ],
    } as ResolvedRoute;

    const code = generateHydrateEntry([route], ROOT, "", false, false);

    expect(code).toContain('searchDefaults: {"page":1}');
  });

  test("rebuilds the client layout chain from scanned layout modules", () => {
    const route = {
      ...makeRoute("/boards", "/app/src/pages/boards/index.tsx"),
      routeChain: [
        { __type: "FURIN_ROUTE" as const, layout: () => null },
        {
          __type: "FURIN_ROUTE" as const,
          layout: () => null,
          sourcePath: "/app/src/pages/boards/_route.tsx",
        },
      ],
    } as ResolvedRoute;

    const code = generateHydrateEntry([route], ROOT, "", false, false);

    expect(code).toContain('import("/app/src/pages/boards/_route.tsx")');
    expect(code).toContain(
      'layout: hotComponent("layout:/app/src/pages/boards/_route.tsx", __furin_layout_route_0.component)'
    );
    expect(code).not.toContain("?? __furin_layout_0.default");
    expect(code).toContain("parent: __furin_parent");
  });

  test("clientLogging off (default) — omits evlog from the client entry", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "", false, false);
    expect(code).not.toContain('from "evlog"');
    expect(code).not.toContain('from "evlog/http"');
    expect(code).not.toContain("initLogger(");
    expect(code).toContain("log: undefined,");
  });

  test("clientLogging on — injects evlog imports and initLogger", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "", true, false);
    expect(code).toContain('import { initLogger, log } from "evlog";');
    expect(code).toContain('import { createHttpLogDrain } from "evlog/http";');
    expect(code).toContain("initLogger(");
    expect(code).toContain("log: log,");
  });

  // ── B13: with basePath — stripping logic injected ────────────────────────────

  test("route regexes escape static regex metacharacters", () => {
    const code = generateHydrateEntry(
      [makeRoute("/v1.0", "/app/src/pages/v1.0.tsx")],
      ROOT,
      "",
      false, false
    );

    const expression = code.match(/new RegExp\(("[^\n]+?")\)/)?.[1];
    const matcher = new RegExp(JSON.parse(expression ?? '""'));
    expect(matcher.test("/v1.0")).toBe(true);
    expect(matcher.test("/v1x0")).toBe(false);
  });

  test("emits specific client routes before a catch-all", () => {
    const code = generateHydrateEntry(
      [
        makeRoute("/*", "/app/src/pages/[...rest].tsx"),
        makeRoute("/", "/app/src/pages/index.tsx"),
        makeRoute("/contact", "/app/src/pages/contact.tsx"),
      ],
      ROOT,
      "",
      false, false
    );

    expect(code.indexOf('pattern: "/contact"')).toBeLessThan(
      code.indexOf('pattern: "/*"'),
    );
    expect(code.indexOf('pattern: "/"')).toBeLessThan(
      code.indexOf('pattern: "/*"'),
    );
  });

  test("with basePath — log drain endpoint is prefixed", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "/furin", true, false);
    expect(code).toContain('endpoint: "/furin/_furin/ingest"');
  });

  test("without basePath — log drain endpoint is the bare path", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "", true, false);
    expect(code).toContain('endpoint: "/_furin/ingest"');
  });

  test("hands the base path to the hydration runtime", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "/furin", false, false);
    expect(code).toContain('basePath: "/furin",');
  });

  test("tells the hydration runtime that page URLs start with their locale", () => {
    expect(generateHydrateEntry(ROUTES, ROOT, "", false, true)).toContain("i18n: true,");
    expect(generateHydrateEntry(ROUTES, ROOT, "", false, false)).toContain("i18n: false,");
  });

  test("client bundle keeps shared router contexts when a page imports Link", async () => {
    const tmpRoot = mkdtempSync(join(import.meta.dir, ".tmp-hydrate-entry-"));
    const outDir = join(tmpRoot, "out");
    mkdirSync(outDir, { recursive: true });

    try {
      const rootPath = join(tmpRoot, "root.tsx");
      const pagePath = join(tmpRoot, "index.tsx");
      const hydratePath = join(tmpRoot, "_hydrate.tsx");

      writeFileSync(
        rootPath,
        [
          'import { defineRootRoute } from "@teyik0/furin/client";',
          "",
          "export const route = defineRootRoute().layout(({ children }) => <div>{children}</div>);",
        ].join("\n")
      );

      writeFileSync(
        pagePath,
        [
          'import { defineRoute } from "@teyik0/furin/client";',
          'import { Link } from "@teyik0/furin/link";',
          "",
          'export const route = defineRoute("/").page(() => <Link to="/docs">Docs</Link>);',
        ].join("\n")
      );

      writeFileSync(
        hydratePath,
        generateHydrateEntry([makeRoute("/", pagePath)], rootPath, "", false, false)
      );

      const result = await runProcess(
        [
          "bun",
          "build",
          hydratePath,
          "--outdir",
          outDir,
          "--splitting",
          "--format",
          "esm",
          "--target",
          "browser",
        ],
        { cwd: join(import.meta.dir, "../.."), timeoutMs: 14_000 }
      );

      expect(result.exitCode, result.stderr).toBe(0);

      const chunks: string[] = [];
      for (const file of readdirSync(outDir)) {
        if (file.endsWith(".js")) {
          chunks.push(readFileSync(join(outDir, file), "utf8"));
        }
      }
      const bundleText = chunks.join("\n");

      // Search and one document context, plus the Symbol.for-shared initializers
      // for the router and router store (two each), query and route snapshots.
      expect((bundleText.match(/createContext\(null\)/g) ?? []).length).toBe(8);
    } finally {
      rmSync(tmpRoot, { force: true, recursive: true });
    }
  });
});

// ── Boundary chain emission (Slice 6) ─────────────────────────────────────────
//
// The client must render the same interleaved React tree as the server.
// To do that, each loaded route carries a `segmentBoundaries` array of
// { depth, error?, notFound? } triples. Boundary modules are non-critical:
// they should be imported lazily with the page module, not statically in the
// hydrate entry, so they don't inflate the initial shared chunk.

/** Builds a ResolvedRoute with a populated `segmentBoundaries` list. */
function makeRouteWithBoundaries(
  pattern: string,
  filePath: string,
  boundaries: Array<{
    depth: number;
    errorPath?: string;
    notFoundPath?: string;
    pendingPath?: string;
  }>
): ResolvedRoute {
  return {
    ...makeRoute(pattern, filePath),
    // Component identity doesn't matter here — only the paths are used for
    // hydrate emission. The tests synthesize marker objects.
    segmentBoundaries: boundaries.map((b) => ({
      depth: b.depth,
      // Marker components — `generateHydrateEntry` only reads the `*Path`
      // fields, so the identity of these functions doesn't matter.
      error: b.errorPath ? () => null : undefined,
      errorPath: b.errorPath,
      notFound: b.notFoundPath ? () => null : undefined,
      notFoundPath: b.notFoundPath,
      pendingPath: b.pendingPath,
      path: (b.errorPath ?? b.notFoundPath ?? filePath).split("/").slice(0, -1).join("/"),
    })),
  } as ResolvedRoute;
}

// Hoisted regex literals — Biome's `useTopLevelRegex` rule requires them out
// of the hot path; declaring them at module scope also makes the intent (what
// the hydrate output is expected to look like) clearer.
const STATIC_BOUNDARY_IMPORT_RE = /import __furin_bnd_\d+ from/;
const ERROR_LAZY_IMPORT_RE = /import\("\/app\/src\/pages\/layout\.tsx"\)/;
const NOT_FOUND_LAZY_IMPORT_RE = /import\("\/app\/src\/pages\/blog\/layout\.tsx"\)/;
const ERROR_BOUNDARY_DEPTH0_RE =
  /segmentBoundaries:\s*\[\s*\{\s*depth:\s*0,\s*error:\s*__furin_bnd_\d+/;
const NOT_FOUND_BOUNDARY_DEPTH1_RE =
  /segmentBoundaries:\s*\[\s*\{\s*depth:\s*1,\s*notFound:\s*__furin_bnd_\d+/;
const ROUTE_PENDING_BOUNDARY_RE = /\{\s*depth:\s*1,\s*pending:\s*__furin_bnd_\d+\.route\.pending\s*\}/;
const ERROR_AND_NOT_FOUND_BOUNDARY_RE =
  /\{\s*depth:\s*0,\s*error:\s*(__furin_bnd_\d+)\.route\.errorComponent,\s*notFound:\s*\1\.route\.notFoundComponent\s*\}/;

describe("generateHydrateEntry — boundary chain emission", () => {
  test("no segmentBoundaries → no `segmentBoundaries:` field in the emitted route", () => {
    const routes = [makeRoute("/", "/app/src/pages/index.tsx")];
    const code = generateHydrateEntry(routes, ROOT, "", false, false);
    expect(code).not.toContain("segmentBoundaries: [");
  });

  test("route with error boundary at depth 0 → lazy import + segmentBoundaries field", () => {
    const errorPath = "/app/src/pages/layout.tsx";
    const routes = [
      makeRouteWithBoundaries("/", "/app/src/pages/index.tsx", [{ depth: 0, errorPath }]),
    ];
    const code = generateHydrateEntry(routes, ROOT, "", false, false);

    expect(code).not.toMatch(STATIC_BOUNDARY_IMPORT_RE);
    expect(code).toMatch(ERROR_LAZY_IMPORT_RE);

    // The route entry carries `segmentBoundaries` referencing that identifier.
    expect(code).toMatch(ERROR_BOUNDARY_DEPTH0_RE);
    expect(code).not.toContain("isRoot: false");
  });

  test("a group boundary at root chain depth does not own the root fallback", () => {
    const route = makeRouteWithBoundaries("/page", "/app/src/pages/(outer)/page.tsx", [
      { depth: 0, errorPath: "/app/src/pages/(outer)/layout.tsx" },
    ]);
    const code = generateHydrateEntry([route], ROOT, "", false, false);
    expect(code).toContain("isRoot: false");
  });

  test("route with notFound boundary at middle depth → lazy import + field", () => {
    const notFoundPath = "/app/src/pages/blog/layout.tsx";
    const routes = [
      makeRouteWithBoundaries("/blog/:slug", "/app/src/pages/blog/$slug.tsx", [
        { depth: 1, notFoundPath },
      ]),
    ];
    const code = generateHydrateEntry(routes, ROOT, "", false, false);
    expect(code).not.toMatch(STATIC_BOUNDARY_IMPORT_RE);
    expect(code).toMatch(NOT_FOUND_LAZY_IMPORT_RE);
    expect(code).toMatch(NOT_FOUND_BOUNDARY_DEPTH1_RE);
  });

  test("a boundary shared by two routes → emitted as lazy import once per route", () => {
    const errorPath = "/app/src/pages/layout.tsx";
    const routes = [
      makeRouteWithBoundaries("/", "/app/src/pages/index.tsx", [{ depth: 0, errorPath }]),
      makeRouteWithBoundaries("/about", "/app/src/pages/about.tsx", [{ depth: 0, errorPath }]),
    ];
    const code = generateHydrateEntry(routes, ROOT, "", false, false);

    expect(code).not.toMatch(STATIC_BOUNDARY_IMPORT_RE);
    const lazyMatches = code.match(/import\("\/app\/src\/pages\/layout\.tsx"\)/g);
    expect(lazyMatches?.length ?? 0).toBe(2);
  });

  test("error + notFound declared by one route → one boundary entry reading both", () => {
    const errorPath = "/app/src/pages/layout.tsx";
    const routes = [
      makeRouteWithBoundaries("/", "/app/src/pages/index.tsx", [
        { depth: 0, errorPath, notFoundPath: errorPath },
      ]),
    ];
    const code = generateHydrateEntry(routes, ROOT, "", false, false);
    expect(code).toMatch(ERROR_AND_NOT_FOUND_BOUNDARY_RE);
  });

  test("a route's .pending() → pending read from its route export", () => {
    const pagePath = "/app/src/pages/blog/$slug.tsx";
    const routes = [
      makeRouteWithBoundaries("/blog/:slug", pagePath, [
        { depth: 1, pendingPath: pagePath },
      ]),
    ];
    const code = generateHydrateEntry(routes, ROOT, "", false, false);
    expect(code).toMatch(ROUTE_PENDING_BOUNDARY_RE);
  });
});

// ── HMR hardening — prevent hydration mismatches on loader-bearing routes ─────
//
// When a _route.tsx with a loader is edited, the server re-evaluates the
// loader and returns fresh data, but the client DOM still carries the old
// __FURIN_DATA__. Without these guards the client re-hydrates with stale
// data and React throws a hydration mismatch.

describe("generateHydrateEntry — HMR hardening", () => {
  test("keeps page and root component identities stable across hot updates", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "", false, false);

    expect(code).toContain('hotComponent("page:/app/src/pages/index.tsx"');
    expect(code).toContain('rootKey: "root:/app/src/pages/root.tsx"');
    expect(code).toContain(
      'activeHotKeys: ["page:/app/src/pages/index.tsx","root:/app/src/pages/root.tsx"]'
    );
  });

  test("does NOT emit import.meta.hot.accept after the IIFE", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "", false, false);
    // The accept handler was removed because Bun re-evaluates the entry module
    // anyway, so the IIFE itself handles both mount and re-render paths.
    expect(code).not.toContain("import.meta.hot.accept(() => {");
  });

  test("reloads after the native HMR WebSocket reconnects", () => {
    const code = generateHydrateEntry(ROUTES, ROOT, "", false, false);

    expect(code).toContain('import.meta.hot.on("bun:ws:disconnect"');
    expect(code).toContain('import.meta.hot.on("bun:ws:connect"');
    expect(code).toContain("window.location.reload();");
  });
});

describe("production hydrate entry", () => {
  test("ships no absolute project paths in the client bundle", async () => {
    const app = createTmpApp("cli-app");
    try {
      const { root, routes } = await scanPages({ pagesDir: join(app.path, "src/pages"), prefix: "", style: "tanstack" });
      const outDir = join(app.path, "production-build");
      await buildClient(routes, {
        basePath: "",
        clientLogging: false,
        outDir,
        publicPath: "/_client/",
        rootLayout: root.path,
      });
      const clientDir = join(outDir, "client");
      const code = readdirSync(clientDir)
        .filter((file) => file.endsWith(".js"))
        .map((file) => readFileSync(join(clientDir, file), "utf8"))
        .join("\n");
      expect(code.includes("__FURIN_DATA__")).toBe(true);
      expect(code.includes(app.path)).toBe(false);
      expect(code.includes("[furin] Hydration failed")).toBe(false);
      expect(code.includes("[furin] No client route matches")).toBe(false);
    } finally {
      app.cleanup();
    }
  });
});
