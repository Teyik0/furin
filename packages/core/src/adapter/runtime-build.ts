import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildClient } from "../build/client.ts";
import type { EntryAppContext } from "../build/entry-template.ts";
import {
  type BuildRoot,
  type BuildRouteInput,
  rootHasRequestLoader,
  routeBuildInfo,
} from "../build/route-metadata.ts";
import { toPosixPath } from "../build/shared.ts";
import type { BuildAppOptions } from "../build/types.ts";
import type { RouteInstanceSpec } from "../plugin/route-manifest.ts";
import type { RouteRegistrySnapshot } from "../plugin/route-registry.ts";
import { composableRouteModuleSpecifier } from "../plugin/route-registry.ts";
import { routeSourcePaths } from "../plugin/route-tree.ts";
import { generateProdIndexHtml } from "../server/render/shell.ts";
import type { RootLayout } from "../server/router/types.ts";
import { clientDirNameForPrefix } from "../shared/prefix.ts";

// import.meta.resolve() runs at runtime (not inlined at bundle time), resolves
// through package exports, and is the Web-standard API. The main entry is
// `src/furin.ts` (or `dist/furin.js`), so we strip two path segments to reach
// the package root.
const _pkgRoot = dirname(dirname(fileURLToPath(import.meta.resolve("@teyik0/furin"))));
const _pkgSrcDir = existsSync(join(_pkgRoot, "src", "furin.ts"))
  ? join(_pkgRoot, "src")
  : join(_pkgRoot, "dist");
// The published package always ships `src/` (see package.json "files"), and the
// "bun" export condition resolves to the TypeScript sources, so the fingerprint
// inputs are always the `.ts` files. Some of these inputs (e.g. entry-template)
// are never emitted to `dist/` as `.js`, so detecting the extension off the dist
// copy would point at files that don't exist and silently weaken the build ID.
const _ext = ".ts";

/**
 * Typed runtime modules are bundled from the TypeScript sources the package
 * always ships, also when this module runs from `dist/`.
 */
export function frameworkSourceModule(path: string): string {
  return join(_pkgRoot, "src", path);
}
const PPR_ROUTE_IMPORT_RE = /ppr-route(?:\.ts)?$/;
const MIXED_CACHE_IMPORT_RE = /mixed-cache(?:\.ts)?$/;
const ANY_MODULE_RE = /.*/;
const REACT_SERVER_IMPORT_RE = /^react-dom\/server(?:\.edge)?$/;
const REACT_STATIC_IMPORT_RE = /^react-dom\/static\.edge$/;
const SCRIPT_FILE_RE = /\.[cm]?[jt]sx?$/;
const BUILD_ID_INPUT_PATHS = [
  `${_pkgSrcDir}/build/compile-entry${_ext}`,
  `${_pkgSrcDir}/build/entry-template${_ext}`,
  `${_pkgSrcDir}/build/request-keys${_ext}`,
  `${_pkgSrcDir}/plugin/route-registry${_ext}`,
  `${_pkgSrcDir}/plugin/route-tree${_ext}`,
  `${_pkgSrcDir}/server/render/buffered-render${_ext}`,
  `${_pkgSrcDir}/server/render/document.tsx`,
  `${_pkgSrcDir}/server/render/document-stream${_ext}`,
  `${_pkgSrcDir}/server/render/element.tsx`,
  `${_pkgSrcDir}/server/render/index${_ext}`,
  `${_pkgSrcDir}/server/render/isr${_ext}`,
  `${_pkgSrcDir}/server/render/isr-revalidation${_ext}`,
  `${_pkgSrcDir}/server/render/isr-shared-cache${_ext}`,
  `${_pkgSrcDir}/server/render/loader-errors${_ext}`,
  `${_pkgSrcDir}/server/render/loader-segments${_ext}`,
  `${_pkgSrcDir}/server/render/loaders${_ext}`,
  `${_pkgSrcDir}/server/render/mixed-cache${_ext}`,
  `${_pkgSrcDir}/server/render/not-found${_ext}`,
  `${_pkgSrcDir}/server/render/observe-loader${_ext}`,
  `${_pkgSrcDir}/server/render/ppr-route${_ext}`,
  `${_pkgSrcDir}/server/render/ppr-document${_ext}`,
  `${_pkgSrcDir}/server/render/prepare-render${_ext}`,
  `${_pkgSrcDir}/server/render/request-loaders${_ext}`,
  `${_pkgSrcDir}/server/render/route-frame-transport${_ext}`,
  `${_pkgSrcDir}/server/render/shell${_ext}`,
  `${_pkgSrcDir}/server/render/ssr${_ext}`,
  `${_pkgSrcDir}/server/render/ssr-transport${_ext}`,
  `${_pkgSrcDir}/shared/compact-json${_ext}`,
  `${_pkgSrcDir}/shared/deferred-ndjson${_ext}`,
  `${_pkgSrcDir}/shared/route-frame${_ext}`,
];

function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function nearestFingerprintFile(
  directory: string,
  names: string[],
  boundary: string | undefined
): string | undefined {
  let current: string | undefined = directory;
  while (current !== undefined) {
    for (const name of names) {
      const path = join(current, name);
      if (existsSync(path)) {
        return path;
      }
    }
    const parent = dirname(current);
    current = parent === current || current === boundary ? undefined : parent;
  }
  return undefined;
}

/**
 * Deterministic build-ID input covering everything that can change rendered
 * output: client chunks, route shape, route/root/error/not-found source
 * contents, their application dependencies and the framework's own render pipeline sources.
 */
export async function createBuildFingerprint(
  entryChunk: string,
  cssChunks: string[],
  routes: BuildRouteInput[],
  root: BuildRoot | RootLayout,
  serverEntry: string | null,
  routeSources: string[],
  projectRoot: string
): Promise<string> {
  const rootBoundary = existsSync(projectRoot) ? realpathSync(projectRoot) : projectRoot;
  const fingerprintPaths = new Set<string>([
    root.path,
    ...routes.map((route) => route.path),
    ...routeSources,
    ...BUILD_ID_INPUT_PATHS,
  ]);
  const lockfile = nearestFingerprintFile(projectRoot, ["bun.lock", "bun.lockb"], undefined);
  if (lockfile) {
    fingerprintPaths.add(lockfile);
  }
  if (serverEntry) {
    fingerprintPaths.add(serverEntry);
  }
  if (root.errorPath) {
    fingerprintPaths.add(root.errorPath);
  }
  if (root.notFoundPath) {
    fingerprintPaths.add(root.notFoundPath);
  }
  for (const route of routes) {
    for (const segment of route.segmentBoundaries) {
      if (segment.errorPath) {
        fingerprintPaths.add(segment.errorPath);
      }
      if (segment.notFoundPath) {
        fingerprintPaths.add(segment.notFoundPath);
      }
      if (segment.pendingPath) {
        fingerprintPaths.add(segment.pendingPath);
      }
    }
  }
  const sources = new Map<string, string>();
  const visit = async (inputPath: string): Promise<void> => {
    const path = existsSync(inputPath) ? realpathSync(inputPath) : inputPath;
    fingerprintPaths.delete(inputPath);
    fingerprintPaths.add(path);
    if (sources.has(path)) {
      return;
    }
    sources.set(path, "");
    const bytes = existsSync(path) ? await Bun.file(path).arrayBuffer() : new ArrayBuffer(0);
    const isScript = SCRIPT_FILE_RE.test(path);
    const content = isScript ? new TextDecoder().decode(bytes) : "";
    const isDependency = toPosixPath(path).includes("/node_modules/");
    sources.set(path, isDependency || !isScript ? Bun.hash(bytes).toString(16) : content);
    if (!isScript) {
      return;
    }
    const relativePath = toPosixPath(relative(rootBoundary, path));
    const manifestBoundary =
      relativePath === ".." || relativePath.startsWith("../") || isAbsolute(relativePath)
        ? undefined
        : rootBoundary;
    const manifest = nearestFingerprintFile(dirname(path), ["package.json"], manifestBoundary);
    if (manifest) {
      fingerprintPaths.add(manifest);
      await visit(manifest);
    }
    const transpiler = new Bun.Transpiler({ loader: path.endsWith("x") ? "tsx" : "ts" });
    await Promise.all(
      transpiler.scanImports(content).flatMap(({ path: specifier, kind }) => {
        let dependency: string;
        try {
          dependency =
            kind === "require-call" || kind === "require-resolve"
              ? createRequire(path).resolve(specifier)
              : Bun.resolveSync(specifier, dirname(path));
        } catch {
          // Build plugins can supply imports that have no filesystem path.
          return [];
        }
        if (!isAbsolute(dependency)) {
          return [];
        }
        fingerprintPaths.add(dependency);
        return [visit(dependency)];
      })
    );
  };
  await Promise.all([...fingerprintPaths].map(visit));
  for (const path of BUILD_ID_INPUT_PATHS) {
    if (!existsSync(path)) {
      console.warn(
        `[furin] Warning: build fingerprint input "${toPosixPath(path)}" is missing — ` +
          "the generated build ID may not reflect all framework changes."
      );
    }
  }

  const fileParts = (
    await Promise.all(
      [...fingerprintPaths].map(async (path) => {
        const content = sources.get(path) ?? (existsSync(path) ? await Bun.file(path).text() : "");
        return `${stableFingerprintPath(path, projectRoot)}:${content}`;
      })
    )
  ).sort(compareCodeUnits);

  const routeParts = routes
    .map((route) =>
      JSON.stringify({
        mode: route.mode,
        path: stableFingerprintPath(route.path, projectRoot),
        pattern: route.pattern,
        requestKeys: route.requestKeys?.toSorted(),
        requestKeysByLoader: route.requestKeysByLoader?.map((keys) => keys.toSorted()),
      })
    )
    .sort(compareCodeUnits);

  return [entryChunk, ...[...cssChunks].toSorted(), ...routeParts, ...fileParts].join("\n");
}

function stableFingerprintPath(path: string, projectRoot: string): string {
  const absolutePath = existsSync(path) ? realpathSync(path) : path;
  const posixPath = toPosixPath(absolutePath);
  const dependencyStart = posixPath.indexOf("/node_modules/");
  if (dependencyStart !== -1) {
    return `dependency/${posixPath.slice(dependencyStart + "/node_modules/".length)}`;
  }
  const projectPath = relative(realpathSync(projectRoot), absolutePath);
  if (
    !isAbsolute(projectPath) &&
    projectPath !== ".." &&
    !projectPath.startsWith("../") &&
    !projectPath.startsWith("..\\")
  ) {
    return `app/${toPosixPath(projectPath)}`;
  }
  const frameworkPath = relative(_pkgRoot, absolutePath);
  if (
    !isAbsolute(frameworkPath) &&
    frameworkPath !== ".." &&
    !frameworkPath.startsWith("../") &&
    !frameworkPath.startsWith("..\\")
  ) {
    return `furin/${toPosixPath(frameworkPath)}`;
  }
  return `external/${toPosixPath(projectPath)}`;
}

export function buildCompileMetadata(root: BuildRoot | RootLayout, routes: BuildRouteInput[]) {
  const rootConventions =
    root.errorPath || root.notFoundPath
      ? {
          errorPath: root.errorPath ? toPosixPath(root.errorPath) : undefined,
          notFoundPath: root.notFoundPath ? toPosixPath(root.notFoundPath) : undefined,
        }
      : undefined;

  const routeMetadata: NonNullable<EntryAppContext["routeMetadata"]> = {};
  for (const route of routes) {
    routeMetadata[toPosixPath(route.path)] = {
      layouts: route.layouts.map((layout) => ({ ...layout, path: toPosixPath(layout.path) })),
      requestKeys: route.requestKeys,
      requestKeysByLoader: route.requestKeysByLoader,
      segmentBoundaries: route.segmentBoundaries.map((boundary) => ({
        depth: boundary.depth,
        errorPath: boundary.errorPath ? toPosixPath(boundary.errorPath) : undefined,
        ...(boundary.fromRoute ? { fromRoute: boundary.fromRoute } : {}),
        notFoundPath: boundary.notFoundPath ? toPosixPath(boundary.notFoundPath) : undefined,
        path: toPosixPath(boundary.path),
        pendingPath: boundary.pendingPath ? toPosixPath(boundary.pendingPath) : undefined,
      })),
    };
  }

  return { rootConventions, routeMetadata };
}

/** One mounted app's build input (root + routes scanned from its pagesDir). */
export interface RuntimeTargetApp extends RouteInstanceSpec {
  root: BuildRoot | RootLayout;
  routeRegistry?: RouteRegistrySnapshot;
  routes: BuildRouteInput[];
}

/** Avoid loading React's resumable renderer in applications without PPR routes. */
export function pprRuntimePlugin(apps: RuntimeTargetApp[]): Bun.BunPlugin {
  const enabled = apps.some((app) =>
    app.routes.some(
      (route) =>
        routeBuildInfo(route).documentMode !== "ssr" &&
        (rootHasRequestLoader(app.root) || routeBuildInfo(route).hasRequestLoader)
    )
  );
  const pprPath = resolve(_pkgSrcDir, "server/render/ppr-route.ts");
  const reactServerPath = fileURLToPath(
    import.meta.resolve(enabled ? "react-dom/server.edge" : "react-dom/server")
  );
  const reactStaticPath = fileURLToPath(import.meta.resolve("react-dom/static.edge"));
  return {
    name: "furin-ppr-runtime",
    setup(build) {
      // Resolve before user plugins: linked-project plugins commonly resolve
      // peer dependencies from their own root and can otherwise recurse.
      build.onResolve({ filter: REACT_SERVER_IMPORT_RE }, ({ importer }) =>
        isFrameworkRuntimeImporter(importer) ? { path: reactServerPath } : undefined
      );
      build.onResolve({ filter: REACT_STATIC_IMPORT_RE }, ({ importer }) =>
        isFrameworkRuntimeImporter(importer) ? { path: reactStaticPath } : undefined
      );
      if (enabled) {
        return;
      }
      build.onResolve({ filter: PPR_ROUTE_IMPORT_RE }, ({ path, importer }) => {
        const absolute = resolve(dirname(importer.split("?")[0] as string), path);
        if (absolute !== pprPath && `${absolute}.ts` !== pprPath) {
          return;
        }
        return { namespace: "furin-no-ppr", path: "ppr" };
      });
      build.onLoad({ filter: ANY_MODULE_RE, namespace: "furin-no-ppr" }, () => ({
        contents: `export function clearPprRouteCache() {}
export function invalidatePprRoute() { return false; }
export function renderPprRoute() { throw new Error("[furin] PPR route missing from the build manifest."); }
export const runPprPublicLoaders = renderPprRoute;`,
        loader: "js",
      }));
    },
  };
}

/** Keep mixed-mode cache code out of builds whose route graph cannot use it. */
export function mixedRuntimePlugin(apps: RuntimeTargetApp[]): Bun.BunPlugin {
  const enabled = apps.some((app) => app.routes.some((route) => routeBuildInfo(route).mixed));
  const mixedPath = resolve(_pkgSrcDir, "server/render/mixed-cache.ts");
  return {
    name: "furin-mixed-runtime",
    setup(build) {
      if (enabled) {
        return;
      }
      build.onResolve({ filter: MIXED_CACHE_IMPORT_RE }, ({ path, importer }) => {
        const absolute = resolve(dirname(importer.split("?")[0] as string), path);
        if (absolute !== mixedPath && `${absolute}.ts` !== mixedPath) {
          return;
        }
        return { namespace: "furin-no-mixed", path: "mixed" };
      });
      build.onLoad({ filter: ANY_MODULE_RE, namespace: "furin-no-mixed" }, () => ({
        contents: `export function clearMixedPublicCache() {}
export function cacheMixedPublicLoader() { throw new Error("[furin] Mixed route missing from the build manifest."); }`,
        loader: "js",
      }));
    },
  };
}

function isFrameworkRuntimeImporter(importer: string): boolean {
  if (importer === "") {
    return false;
  }
  const fromRuntimeRoot = relative(_pkgSrcDir, importer.split("?")[0] as string);
  return (
    fromRuntimeRoot !== ".." &&
    !fromRuntimeRoot.startsWith("../") &&
    !fromRuntimeRoot.startsWith("..\\")
  );
}

export interface RuntimeAppBuild {
  buildId: string;
  clientDir: string;
  entryApp: EntryAppContext;
  indexHtml: string;
}

/** Builds one app's client bundle and compile-context payload. */
export async function buildRuntimeApp(
  app: RuntimeTargetApp,
  projectRoot: string,
  targetDir: string,
  serverEntry: string | null,
  options: BuildAppOptions,
  targetName: string
): Promise<RuntimeAppBuild> {
  const { prefix, root, routes } = app;
  const modulePaths = routeSourcePaths(app);
  const clientDirName = clientDirNameForPrefix(prefix);
  const label = prefix === "" ? "root app" : `app "${prefix}"`;

  const { entryChunk, cssChunks, entryStyles, preloadManifest, routeStyles } = await buildClient(
    routes,
    {
      basePath: prefix,
      clientDirName,
      clientLogging: options.clientLogging ?? false,
      metafilePath: options.analyze
        ? join(dirname(targetDir), "analysis", `${targetName}-${clientDirName}.json`)
        : undefined,
      optimizeImports: options.optimizeImports,
      outDir: targetDir,
      pages: { pagesDir: app.pagesDir, style: app.style },
      routeRegistry: app.routeRegistry,
      plugins: options.plugins,
      preloadRouteChunks: options.preload?.routeChunks,
      publicPath: `${prefix}/_client/`,
      reactCompiler: options.reactCompiler,
      rootLayout: root.path,
    }
  );

  const buildFingerprint = await createBuildFingerprint(
    `${prefix}\n${entryChunk}`,
    cssChunks,
    routes,
    root,
    serverEntry,
    modulePaths,
    projectRoot
  );
  const buildId = Bun.hash(buildFingerprint).toString(16).slice(0, 12);

  const clientDir = join(targetDir, clientDirName);
  const indexHtml = generateProdIndexHtml(
    entryChunk,
    entryStyles,
    buildId,
    undefined,
    false,
    routeStyles
  );
  writeFileSync(join(clientDir, "index.html"), indexHtml);

  const { rootConventions, routeMetadata } = buildCompileMetadata(root, routes);
  console.log(`[furin] Built ${label} (buildId ${buildId})`);

  return {
    buildId,
    clientDir,
    entryApp: {
      buildId,
      clientLogging: options.clientLogging ?? false,
      modulePaths,
      nativeRoutes: composableRouteModuleSpecifier(app),
      prefix,
      preloadManifest,
      rootConventions,
      rootPath: root.path,
      routeMetadata,
      routes: routes.map((route) => ({
        mode: route.mode,
        path: route.path,
        pattern: route.pattern,
      })),
    },
    indexHtml,
  };
}
