import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeDevFiles } from "../../../src/build/hydrate.ts";
import type { ResolvedRoute } from "../../../src/server/router/types.ts";

test("unchanged dev artifacts do not report another write", () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-dev-files-"));
  mkdirSync(join(projectRoot, "src/pages"), { recursive: true });
  const outDir = join(projectRoot, ".furin");
  const log = spyOn(console, "log").mockImplementation(() => undefined);

  try {
    const options = {
      basePath: "",
      clientLogging: false,
      outDir,
      pages: { pagesDir: join(projectRoot, "src/pages"), style: "tanstack" as const },
      publicPath: "/_client/",
      rootLayout: join(projectRoot, "src/pages/__root.tsx"),
      prefix: "",
    };
    writeDevFiles([], options, projectRoot);
    writeDevFiles([], options, projectRoot);

    expect(log).toHaveBeenCalledTimes(1);
  } finally {
    log.mockRestore();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("an unloadable development route is included in generated route types", () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-dev-files-"));
  mkdirSync(join(projectRoot, "src/pages"), { recursive: true });
  const route = {
    mode: "ssr",
    page: { __type: "FURIN_PAGE", _route: { __type: "FURIN_ROUTE" }, component: () => null },
    path: join(projectRoot, "src/pages/cards.tsx"),
    pattern: "/cards",
    layouts: [],
    routeChain: [],
    segmentBoundaries: [],
  } as unknown as ResolvedRoute;

  try {
    const typesPath = join(projectRoot, "furin-env.d.ts");
    writeDevFiles(
      [route],
      {
        basePath: "",
        clientLogging: false,
        outDir: join(projectRoot, ".furin"),
        pages: { pagesDir: join(projectRoot, "src/pages"), style: "tanstack" },
        publicPath: "/_client/",
        rootLayout: join(projectRoot, "src/pages/__root.tsx"),
        prefix: "",
      },
      projectRoot
    );

    expect(readFileSync(typesPath, "utf8")).toContain(
      '"/cards": typeof import("./src/pages/cards").route;'
    );
  } finally {
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("each mounted app adds its route files to the one furin-env.d.ts", () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-dev-files-"));
  for (const file of ["src/pages/__root.tsx", "src/pages/cards.tsx", "src/admin/__root.tsx"]) {
    mkdirSync(join(projectRoot, file, ".."), { recursive: true });
    writeFileSync(join(projectRoot, file), "");
  }
  writeFileSync(join(projectRoot, "src/admin/users.tsx"), "");
  const route = {
    mode: "ssr",
    page: { __type: "FURIN_PAGE", _route: { __type: "FURIN_ROUTE" }, component: () => null },
    path: join(projectRoot, "src/pages/cards.tsx"),
    pattern: "/cards",
    layouts: [],
    routeChain: [],
    segmentBoundaries: [],
  } as unknown as ResolvedRoute;
  const app = (pagesDir: string, prefix: string) => ({
    basePath: prefix,
    clientLogging: false,
    outDir: join(projectRoot, ".furin", prefix),
    pages: { pagesDir: join(projectRoot, pagesDir), style: "tanstack" as const },
    prefix,
    publicPath: `${prefix}/_client/`,
    rootLayout: join(projectRoot, pagesDir, "__root.tsx"),
  });
  const log = spyOn(console, "log").mockImplementation(() => undefined);

  try {
    writeDevFiles([route], app("src/pages", ""), projectRoot);
    writeDevFiles([], app("src/admin", "/admin"), projectRoot);

    const types = readFileSync(join(projectRoot, "furin-env.d.ts"), "utf8");
    expect(types).toContain('"/cards": typeof import("./src/pages/cards").route;');
    expect(types).toContain('    "/cards": {\n      kind: "page";');
    expect(types).toContain('    "/admin/users": {\n      kind: "page";');
  } finally {
    log.mockRestore();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("each mounted app adds its URLs to the one RouteMap, without the locale segment", () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-dev-files-"));
  const i18n = { locales: ["en", "fr"], tags: [] };
  const route = (path: string, pattern: string) =>
    ({
      layouts: [],
      mode: "ssr",
      page: { __type: "FURIN_PAGE", _route: { __type: "FURIN_ROUTE" }, component: () => null },
      path: join(projectRoot, path),
      pattern,
      routeChain: [],
      segmentBoundaries: [],
    }) as unknown as ResolvedRoute;
  const app = (pagesDir: string, prefix: string) => ({
    basePath: prefix,
    clientLogging: false,
    outDir: join(projectRoot, ".furin", prefix),
    pages: {
      ...(prefix === "" ? {} : { i18n }),
      pagesDir: join(projectRoot, pagesDir),
      style: "tanstack" as const,
    },
    prefix,
    publicPath: `${prefix}/_client/`,
    rootLayout: join(projectRoot, pagesDir, "__root.tsx"),
  });
  const log = spyOn(console, "log").mockImplementation(() => undefined);

  try {
    for (const pagesDir of ["src/pages", "src/admin"]) {
      mkdirSync(join(projectRoot, pagesDir), { recursive: true });
      writeFileSync(join(projectRoot, pagesDir, "__root.tsx"), "");
    }
    writeDevFiles(
      [route("src/admin/index.tsx", "/:locale"), route("src/admin/users.tsx", "/:locale/users")],
      app("src/admin", "/admin"),
      projectRoot
    );
    writeDevFiles([route("src/pages/$locale.tsx", "/:locale")], app("src/pages", ""), projectRoot);

    expect(readFileSync(join(projectRoot, "furin-env.d.ts"), "utf8")).toContain(
      `  interface RouteMap {
    "/:locale": typeof import("./src/pages/$locale").route;
    "/admin": typeof import("./src/admin/index").route;
    "/admin/users": typeof import("./src/admin/users").route;
  }`
    );
  } finally {
    log.mockRestore();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});
