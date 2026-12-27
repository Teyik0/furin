import { delocalizePattern } from "../shared/i18n.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateIndexHtml } from "../server/render/shell.ts";
import {
  buildRouteRegex,
  compareRouteSpecificity,
} from "../server/router/patterns.ts";
import type { RouteI18n, RouteStyle } from "../plugin/route-manifest.ts";
import type { ResolvedRoute } from "../server/router/types.ts";
import { type BuildRouteInput, routeBuildInfo } from "./route-metadata.ts";
import type { ClientBoundary } from "../rsc/build/discover.ts";
import { CLIENT_REFERENCE_RUNTIME_PATH } from "../rsc/build/paths.ts";
import { writeRouteTypes } from "./route-types";
import { LINK_MODULE_PATH, toPosixPath } from "./shared.ts";
import type { BuildClientOptions } from "./types";

export function generateClientReferenceEntry(boundaries: readonly ClientBoundary[]): string {
  if (boundaries.length === 0) {
    return "";
  }
  return `import { registerClientLoader } from ${JSON.stringify(CLIENT_REFERENCE_RUNTIME_PATH)};\n${boundaries.map(({ id, path }) => {
    // Keep the Flight identity, but let browser exports resolve Link exactly
    // like RouterProvider and application imports instead of loading its source twice.
    const specifier = toPosixPath(path) === toPosixPath(LINK_MODULE_PATH)
      ? "@teyik0/furin/link"
      : path;
    return `registerClientLoader(${JSON.stringify(id)}, () => import(${JSON.stringify(specifier)}));`;
  }).join("\n")}\n`;
}

/**
 * Generates the client hydration entry.
 *
 * Renders into <div id="root"> (the SSR outlet element) and retains the React
 * root across hot reloads via import.meta.hot.data.root so React Fast Refresh
 * applies in-place instead of remounting.
 *
 * @param routes - Resolved routes to include in the hydration manifest.
 * @param rootLayout - Absolute path to the root layout module.
 * @param basePath - Optional sub-path prefix for static deployments (e.g. "/furin").
 *   When set, the generated code strips the prefix from `window.location.pathname`
 *   before matching routes, and passes `basePath` to `RouterProvider` so SPA
 *   navigation uses the correct physical URLs.
 */
export function generateHydrateEntry(
  routes: BuildRouteInput[],
  rootLayout: string,
  basePath: string,
  clientLogging: boolean,
  i18n: boolean
): string {
  // Dev HMR matches registry keys against each module's absolute path.
  return hydrateEntry(routes, rootLayout, basePath, clientLogging, i18n, (path) => path);
}

/**
 * Production variant of {@link generateHydrateEntry}. Without HMR the hot
 * component keys only have to be distinct, so they are hashed instead of
 * shipping absolute build paths to browsers.
 */
export function generateProductionHydrateEntry(
  routes: BuildRouteInput[],
  rootLayout: string,
  basePath: string,
  clientLogging: boolean,
  i18n: boolean
): string {
  return hydrateEntry(routes, rootLayout, basePath, clientLogging, i18n, (path) =>
    Bun.hash(path).toString(16)
  );
}

function hydrateEntry(
  routes: BuildRouteInput[],
  rootLayout: string,
  basePath: string,
  clientLogging: boolean,
  i18n: boolean,
  modulePathKey: (path: string) => string
): string {
  const rootDirectory = toPosixPath(rootLayout).split("/").slice(0, -1).join("/");
  const getBoundaryIdent = (idents: Map<string, string>, filePath: string | undefined) => {
    if (!filePath) {
      return;
    }
    const existing = idents.get(filePath);
    if (existing) {
      return existing;
    }
    const ident = `__furin_bnd_${idents.size}`;
    idents.set(filePath, ident);
    return ident;
  };

  const routeEntries: string[] = [];
  const activeHotComponentKeys = new Set<string>();

  const clientRoutes = [...routes].sort((a, b) =>
    compareRouteSpecificity(b.pattern, a.pattern),
  );

  for (const route of clientRoutes) {
    const resolvedPage = toPosixPath(route.path);
    const regexPattern = buildRouteRegex(route.pattern).regex.source;
    const searchDefaults = routeBuildInfo(route).searchDefaults;
    const boundaryIdents = new Map<string, string>();
    const layoutPaths = (route.routeChain ?? [])
      .slice(1)
      .filter((entry) => entry.layout && entry.sourcePath)
      .map((entry) => entry.sourcePath as string);
    activeHotComponentKeys.add(`page:${modulePathKey(resolvedPage)}`);
    for (const layoutPath of layoutPaths) {
      activeHotComponentKeys.add(`layout:${modulePathKey(toPosixPath(layoutPath))}`);
    }
    const layoutIdents = layoutPaths.map((_, index) => `__furin_layout_${index}`);

    // One boundary literal per route declaring `.error()`, `.notFound()` or
    // `.pending()`; an undeclared field is omitted.
    const boundaryLiterals: string[] = [];
    for (const seg of route.segmentBoundaries ?? []) {
      const errorIdent = getBoundaryIdent(boundaryIdents, seg.errorPath);
      const notFoundIdent = getBoundaryIdent(boundaryIdents, seg.notFoundPath);
      const pendingIdent = getBoundaryIdent(boundaryIdents, seg.pendingPath);
      if (!(errorIdent || notFoundIdent || pendingIdent)) {
        continue;
      }
      const parts = [`depth: ${seg.depth}`];
      if (errorIdent) {
        parts.push(`error: ${errorIdent}.route.errorComponent`);
      }
      if (notFoundIdent) {
        parts.push(`notFound: ${notFoundIdent}.route.notFoundComponent`);
      }
      if (pendingIdent) {
        parts.push(`pending: ${pendingIdent}.route.pending`);
      }
      if (seg.depth === 0 && toPosixPath(seg.path) !== rootDirectory) {
        parts.push("isRoot: false");
      }
      boundaryLiterals.push(`{ ${parts.join(", ")} }`);
    }

    const lazyImports = [
      `import(${JSON.stringify(resolvedPage)})`,
      ...layoutPaths.map((filePath) => `import(${JSON.stringify(toPosixPath(filePath))})`),
      ...[...boundaryIdents.keys()].map((filePath) => `import(${JSON.stringify(toPosixPath(filePath))})`),
    ];
    const importIdents = ["__furin_page", ...layoutIdents, ...boundaryIdents.values()];
    const layoutAssignments = layoutPaths
      .map((filePath, index) => {
        const ident = layoutIdents[index];
        const componentKey = JSON.stringify(
          `layout:${modulePathKey(toPosixPath(filePath))}`
        );
        return `const __furin_layout_route_${index} = ${ident}.route; __furin_parent = { __type: "FURIN_ROUTE", layout: hotComponent(${componentKey}, __furin_layout_route_${index}.component), parent: __furin_parent };`;
      })
      .join(" ");
    const boundaryResult =
      boundaryLiterals.length > 0
        ? `, segmentBoundaries: [${boundaryLiterals.join(", ")}]`
        : "";
    const pageComponentKey = JSON.stringify(`page:${modulePathKey(resolvedPage)}`);
    const loadBody = `Promise.all([${lazyImports.join(", ")}]).then(([${importIdents.join(", ")}]) => { const __furin_page_route = __furin_page.route; let __furin_parent = root; ${layoutAssignments} return { default: { __type: "FURIN_PAGE", _route: { __type: "FURIN_ROUTE", parent: __furin_parent, remountDeps: __furin_page_route.remountDeps }, component: hotComponent(${pageComponentKey}, __furin_page_route.component) }${boundaryResult} }; })`;

    const searchDefaultsEntry = searchDefaults
      ? `, searchDefaults: ${JSON.stringify(searchDefaults)}`
      : "";
    routeEntries.push(
      ` { pattern: ${JSON.stringify(route.pattern)}, regex: new RegExp(${JSON.stringify(regexPattern)}), load: () => ${loadBody}${searchDefaultsEntry} }`
    );
  }

  // Client-side HTTP draining is opt-in (config `clientLogging`): without it the
  // entry imports no evlog module and the runtime logs nothing.
  const loggingSetup = clientLogging
    ? `import { initLogger, log } from "evlog";
import { createHttpLogDrain } from "evlog/http";

initLogger({ drain: createHttpLogDrain({ drain: { endpoint: ${JSON.stringify(`${basePath}/_furin/ingest`)} } }) });
`
    : "";

  const resolvedRootLayout = toPosixPath(rootLayout);
  const rootComponentKey = `root:${modulePathKey(resolvedRootLayout)}`;
  activeHotComponentKeys.add(rootComponentKey);

  // `import.meta.hot` belongs to the module it appears in, so the HMR wiring
  // stays here; everything else lives in the type-checked hydration runtime.
  return `import { hydrateRoot } from "react-dom/client";
import { devHydration, hydrateApp } from "@teyik0/furin/client/internal";
import { route as __furin_root_route } from ${JSON.stringify(resolvedRootLayout)};
${loggingSetup}
if (import.meta.hot) {
  import.meta.hot.on("bun:beforeUpdate", () => {
    window.dispatchEvent(new Event("furin:hmr-before-update"));
  });
  import.meta.hot.on("bun:afterUpdate", () => {
    window.dispatchEvent(new Event("furin:hmr-after-update"));
  });
  const connectionState = ((window as unknown as {
    __FURIN_HMR_CONNECTION__?: { disconnected: boolean; installed: boolean };
  }).__FURIN_HMR_CONNECTION__ ??= { disconnected: false, installed: false });
  if (!connectionState.installed) {
    import.meta.hot.on("bun:ws:disconnect", () => {
      connectionState.disconnected = true;
    });
    import.meta.hot.on("bun:ws:connect", () => {
      if (connectionState.disconnected) {
        window.location.reload();
      }
    });
    connectionState.installed = true;
  }
}

hydrateApp({
  activeHotKeys: ${JSON.stringify([...activeHotComponentKeys])},
  basePath: ${JSON.stringify(basePath)},
  dev: import.meta.hot ? devHydration : undefined,
  hydrateRoot,
  i18n: ${i18n},
  log: ${clientLogging ? "log" : "undefined"},
  rootKey: ${JSON.stringify(rootComponentKey)},
  rootRoute: __furin_root_route,
  routes: (root, hotComponent) => [
${routeEntries.join(",\n")}
  ],
});
`;
}

interface DevRouteTypesApp {
  /** `furin({ i18n })`: its routes carry the locale segment the route types leave out. */
  i18n?: RouteI18n | undefined;
  pagesDir: string;
  routes: ResolvedRoute[];
  style: RouteStyle;
}

/**
 * Apps served by this dev process, by project root then prefix: furin-env.d.ts
 * is one file per project, so every app's write declares them all.
 */
const devRouteTypesApps = new Map<string, Map<string, DevRouteTypesApp>>();

/** Forgets a stopped dev app, so the next write no longer declares its routes. */
export function releaseDevRouteTypes(projectRoot: string, prefix: string): void {
  devRouteTypesApps.get(projectRoot)?.delete(prefix);
}

function writeDevRouteTypes(
  projectRoot: string,
  prefix: string,
  app: DevRouteTypesApp
): boolean {
  const apps = devRouteTypesApps.get(projectRoot) ?? new Map<string, DevRouteTypesApp>();
  devRouteTypesApps.set(projectRoot, apps.set(prefix, app));
  // An app that never started has no stop hook to release it: skip it once
  // its pages directory is gone.
  const live = [...apps].filter(([, { pagesDir }]) => existsSync(pagesDir));
  const rootApp = live.find(([appPrefix]) => appPrefix === "")?.[1];
  return writeRouteTypes(
    rootApp?.i18n === undefined
      ? (rootApp?.routes ?? [])
      : rootApp.routes.map((route) => ({ ...route, pattern: delocalizePattern(route.pattern) })),
    projectRoot,
    live.map(([appPrefix, { i18n, pagesDir, style }]) => ({
      ...(i18n ? { i18n } : {}),
      pagesDir,
      prefix: appPrefix,
      style,
    }))
  );
}

/**
 * Writes _hydrate.tsx + index.html to outDir for dev (Bun HMR) mode, and the
 * app's routes into furin-env.d.ts.
 *
 * Only rewrites a file when its content has actually changed so Bun's --hot
 * watcher does not trigger a spurious reload on every server restart.
 */
export function writeDevFiles(
  routes: ResolvedRoute[],
  {
    outDir,
    rootLayout,
    basePath,
    clientLogging,
    clientBoundaries,
    pages,
    prefix,
  }: BuildClientOptions & {
    pages: { i18n?: RouteI18n | undefined; pagesDir: string; style: RouteStyle };
    prefix: string;
  },
  projectRoot: string,
  serverSourceVersion?: string
): void {
  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }

  // Server-only helpers are absent from Bun's client graph. A live version
  // makes their edits use the same transactional HMR path as client edits.
  const serverVersion =
    serverSourceVersion === undefined
      ? ""
      : `\nif (import.meta.hot) import.meta.hot.data.furinServerSourceVersion = ${JSON.stringify(serverSourceVersion)};\n`;
  const hydrateCode =
    generateClientReferenceEntry(clientBoundaries ?? []) +
    generateHydrateEntry(routes, rootLayout, basePath, clientLogging, pages.i18n !== undefined) +
    serverVersion;
  const hydratePath = join(outDir, "_hydrate.tsx");
  const existingHydrate = existsSync(hydratePath) ? readFileSync(hydratePath, "utf8") : "";
  let changed = false;
  if (hydrateCode !== existingHydrate) {
    writeFileSync(hydratePath, hydrateCode);
    changed = true;
  }

  const indexHtml = generateIndexHtml();
  const indexPath = join(outDir, "index.html");
  const existingIndex = existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "";
  if (indexHtml !== existingIndex) {
    writeFileSync(indexPath, indexHtml);
    changed = true;
  }

  changed =
    writeDevRouteTypes(projectRoot, prefix, { ...pages, routes }) || changed;

  if (changed) {
    console.log(
      "[furin] Dev files written (.furin/_hydrate.tsx + .furin/index.html + furin-env.d.ts)"
    );
  }
}
