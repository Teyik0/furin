import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateIndexHtml } from "../server/render/shell.ts";
import {
  buildRouteRegex,
  compareRouteSpecificity,
} from "../server/router/patterns.ts";
import type { RouteStyle } from "../plugin/route-manifest.ts";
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
  clientLogging: boolean
): string {
  // Dev HMR matches registry keys against each module's absolute path.
  return hydrateEntry(routes, rootLayout, basePath, clientLogging, (path) => path);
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
  clientLogging: boolean
): string {
  return hydrateEntry(routes, rootLayout, basePath, clientLogging, (path) =>
    Bun.hash(path).toString(16)
  );
}

function hydrateEntry(
  routes: BuildRouteInput[],
  rootLayout: string,
  basePath: string,
  clientLogging: boolean,
  modulePathKey: (path: string) => string
): string {
  const rootDirectory = rootLayout.replaceAll("\\", "/").split("/").slice(0, -1).join("/");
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
    const resolvedPage = route.path.replace(/\\/g, "/");
    const regexPattern = buildRouteRegex(route.pattern).regex.source;
    const searchDefaults = routeBuildInfo(route).searchDefaults;
    const boundaryIdents = new Map<string, string>();
    const layoutPaths = (route.routeChain ?? [])
      .slice(1)
      .filter((entry) => entry.layout && entry.sourcePath)
      .map((entry) => entry.sourcePath as string);
    activeHotComponentKeys.add(`page:${modulePathKey(resolvedPage)}`);
    for (const layoutPath of layoutPaths) {
      activeHotComponentKeys.add(`layout:${modulePathKey(layoutPath.replace(/\\/g, "/"))}`);
    }
    const layoutIdents = layoutPaths.map((_, index) => `__furin_layout_${index}`);

    // Emit one boundary literal per segment that actually carries a convention
    // file — segments that only declare one of the two are emitted with the
    // missing field omitted entirely (keeps the generated JS tidy).
    const boundaryLiterals: string[] = [];
    for (const seg of route.segmentBoundaries ?? []) {
      const errorIdent = getBoundaryIdent(boundaryIdents, seg.errorPath);
      const notFoundIdent = getBoundaryIdent(boundaryIdents, seg.notFoundPath);
      const pendingIdent = getBoundaryIdent(boundaryIdents, seg.pendingPath);
      if (!(errorIdent || notFoundIdent || pendingIdent)) {
        continue;
      }
      const parts = [`depth: ${seg.depth}`];
      // TanStack style: `.error()` / `.notFound()` live on the route export.
      const errorExport = seg.fromRoute ? "route.errorComponent" : "default";
      const notFoundExport = seg.fromRoute ? "route.notFoundComponent" : "default";
      if (errorIdent) {
        parts.push(`error: ${errorIdent}.${errorExport}`);
      }
      if (notFoundIdent) {
        parts.push(`notFound: ${notFoundIdent}.${notFoundExport}`);
      }
      // `.pending()` stores its options with it; `loading.tsx` exports them by name.
      if (pendingIdent) {
        parts.push(
          seg.fromRoute
            ? `pending: ${pendingIdent}.route.pending`
            : `pending: { component: ${pendingIdent}.default, minMs: ${pendingIdent}.pendingMinMs, ms: ${pendingIdent}.pendingMs }`
        );
      }
      if (seg.depth === 0 && seg.path.replaceAll("\\", "/") !== rootDirectory) {
        parts.push("isRoot: false");
      }
      boundaryLiterals.push(`{ ${parts.join(", ")} }`);
    }

    const lazyImports = [
      `import(${JSON.stringify(resolvedPage)})`,
      ...layoutPaths.map((filePath) => `import(${JSON.stringify(filePath.replace(/\\/g, "/"))})`),
      ...[...boundaryIdents.keys()].map((filePath) => `import(${JSON.stringify(filePath.replace(/\\/g, "/"))})`),
    ];
    const importIdents = ["__furin_page", ...layoutIdents, ...boundaryIdents.values()];
    const layoutAssignments = layoutPaths
      .map((filePath, index) => {
        const ident = layoutIdents[index];
        const componentKey = JSON.stringify(
          `layout:${modulePathKey(filePath.replace(/\\/g, "/"))}`
        );
        return `const __furin_layout_route_${index} = ${ident}.route; __furin_parent = { __type: "FURIN_ROUTE", layout: hotComponent(${componentKey}, __furin_layout_route_${index}.component), parent: __furin_parent };`;
      })
      .join(" ");
    const boundaryResult =
      boundaryLiterals.length > 0
        ? `, segmentBoundaries: [${boundaryLiterals.join(", ")}]`
        : "";
    const pageComponentKey = JSON.stringify(`page:${modulePathKey(resolvedPage)}`);
    const loadBody = `Promise.all([${lazyImports.join(", ")}]).then(([${importIdents.join(", ")}]) => { const __furin_page_route = __furin_page.route; let __furin_parent = root; ${layoutAssignments} return { default: { __type: "FURIN_PAGE", _route: { __type: "FURIN_ROUTE", parent: __furin_parent, loaderDeps: __furin_page_route.loaderDeps, remountDeps: __furin_page_route.remountDeps }, component: hotComponent(${pageComponentKey}, __furin_page_route.component) }${boundaryResult} }; })`;

    const searchDefaultsEntry = searchDefaults
      ? `, searchDefaults: ${JSON.stringify(searchDefaults)}`
      : "";
    routeEntries.push(
      ` { pattern: ${JSON.stringify(route.pattern)}, regex: new RegExp(${JSON.stringify(regexPattern)}), load: () => ${loadBody}${searchDefaultsEntry} }`
    );
  }

  // basePath stripping: when deployed to a sub-path (e.g. /furin), strip the
  // prefix before route matching so patterns like /docs/routing still work.
  const basePathLiteral = JSON.stringify(basePath);
  // Strip basePath only when it matches on a path boundary (prevents "/furin" from
  // matching "/furinity/foo"). The boundary holds when the pathname ends exactly
  // at the prefix length OR the next character is "/".
  // Route regexes accept the same trailing slash as native Elysia routes.
  // Preserve catch-all tails, including the empty tail in "/docs/".
  const pathnameExpr = `(() => { const p = window.location.pathname; const b = __furinBasePath; return (b && p.startsWith(b) && (p.length === b.length || p[b.length] === "/")) ? p.slice(b.length) || "/" : p; })()`;

  // Log drain endpoint: prepend basePath so the request goes to the correct origin path.
  const logEndpoint = `__furinBasePath + "/_furin/ingest"`;

  // Client-side HTTP draining is opt-in (config `clientLogging`). When disabled
  // we emit neither the hydrate-entry evlog imports nor initLogger, and define a
  // no-op `log` shim so the hydration body's log.* calls stay valid.
  const loggingImports = clientLogging
    ? 'import { initLogger, log } from "evlog";\nimport { createHttpLogDrain } from "evlog/http";\n'
    : "";
  const loggerSetup = clientLogging
    ? `initLogger({ drain: createHttpLogDrain({ drain: { endpoint: ${logEndpoint} } }) });`
    : "const log = { error() {}, info() {} };";

  // RouterProvider receives basePath so navigate() / Link push physical paths.
  const routerProviderDefaults = `\n      autoRefresh: true,\n      basePath: __furinBasePath,\n      defaultPreload: "intent",\n      defaultPreloadDelay: 50,\n      defaultPreloadStaleTime: 30000,\n      prefetchCacheSize: 50,\n      syncPath,\n      syncUrl,`;

  const resolvedRootLayout = rootLayout.replace(/\\/g, "/");
  const rootComponentKey = JSON.stringify(`root:${modulePathKey(resolvedRootLayout)}`);
  activeHotComponentKeys.add(`root:${modulePathKey(resolvedRootLayout)}`);
  const activeHotComponentKeysLiteral = JSON.stringify([...activeHotComponentKeys]);

  return `import { hydrateRoot } from "react-dom/client";
import { createElement, type ReactNode } from "react";
${loggingImports}import { DocumentProvider, type DocumentState, type HotComponentRegistry, reconcileHotComponentRegistry, updateHotComponent } from "@teyik0/furin/client";
import { RouterProvider } from "@teyik0/furin/link";
import { findRouteFailure, fromCrossJSON, parseDeferredNdjson } from "@teyik0/furin/link";
import type { SerovalNode } from "seroval";
import { route as __furin_root_route } from ${JSON.stringify(resolvedRootLayout)};

const __furinBasePath = ${basePathLiteral};
${loggerSetup}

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

const hotComponentRegistry = ((window as unknown as {
  __FURIN_HOT_COMPONENTS__?: HotComponentRegistry;
}).__FURIN_HOT_COMPONENTS__ ??= new Map());
reconcileHotComponentRegistry(hotComponentRegistry, new Set(${activeHotComponentKeysLiteral}));
const hotComponent = <Props,>(key: string, component: (props: Props) => ReactNode) =>
  import.meta.hot ? updateHotComponent(hotComponentRegistry, key, component) : component;
const __furin_root_component = hotComponent(${rootComponentKey}, __furin_root_route.component);
const root = {
  ...__furin_root_route,
  component: __furin_root_component,
  layout: __furin_root_component,
};

const routes = [
${routeEntries.join(",\n")}
];

const pathname = ${pathnameExpr};
const _match = routes.find((r) => r.regex.test(pathname));

// Parse the server-embedded loader payload up front. It carries:
//   - normal loader props under arbitrary keys,
//   - __furinMatches, one match per route segment. A failed match carries the
//     error digest when SSR caught an error, or the not-found payload when the
//     server rendered the catch-all not-found (direct load to an unknown URL,
//     emitted by renderRootNotFound) OR a matched loader threw notFound(). The
//     latter still has a _match; the former does not — so the two cases fork
//     on _match below.
const dataEl = document.getElementById("__FURIN_DATA__");
const frameTemplate = document.getElementById("__FURIN_ROUTE_FRAMES__") as HTMLTemplateElement | null;
let loaderData = dataEl ? JSON.parse(dataEl.textContent || "{}") : {};
const syncEl = document.getElementById("__FURIN_SYNC__");
const syncConfig = syncEl ? JSON.parse(syncEl.textContent || "{}") : {};
const syncPath = typeof syncConfig.path === "string" ? syncConfig.path : undefined;
const syncUrl = typeof syncConfig.url === "string" ? syncConfig.url : undefined;
const headEl = document.getElementById("__FURIN_HEAD__");
const routeStylesEl = document.getElementById("__FURIN_STYLES__");
const head = headEl ? JSON.parse(headEl.textContent || "{}") : {};
const entryEl = document.querySelector("script[data-furin-entry][src]") as HTMLScriptElement | null;
const frameworkModules = Array.from(
  document.querySelectorAll("script[data-furin-framework-module][src]")
).map((script) => script.getAttribute("src") ?? "").filter(Boolean);
const buildId = document.querySelector('meta[name="furin-build-id"]')?.getAttribute("content") ?? undefined;
const faviconHref = document.querySelector('link[rel="icon"]')?.getAttribute("href") ?? undefined;
const documentState: DocumentState = {
  assets: {
    buildId,
    entryModule: entryEl?.getAttribute("src") ?? undefined,
    extensionErrorFilterScript: document.querySelector("[data-furin-extension-error-filter]")?.textContent ?? undefined,
    faviconHref,
    frameworkModules,
    routeStyles: routeStylesEl ? JSON.parse(routeStylesEl.textContent || "{}") : undefined,
    staticMode: document.querySelector('meta[name="furin-mode"][content="static"]') !== null,
    stylesheets: Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
      .map((link) => link.getAttribute("href") ?? "")
      .filter(Boolean),
  },
  dataJson: dataEl?.textContent ?? undefined,
  head,
  nonce: entryEl?.nonce || undefined,
  routeFrames: frameTemplate?.hasAttribute("data-furin-document-state")
    ? (frameTemplate.content.textContent ?? "")
    : undefined,
  syncJson: syncEl?.textContent ?? undefined,
};

// ── Deferred data hydration ─────────────────────────────────────────────────
// window.__FURIN_DEFERRED__ is injected by the server when a loader returns
// defer(). It carries:
//   - _chunks: raw CrossJSON chunks keyed by field name (from late <script> tags)
// We deserialise each chunk with fromCrossJSON and create a Promise so <Await>
// components receive a proper resolved Promise instead of the raw CrossJSON node.
// Sync loader fields live exclusively in __FURIN_DATA__ (read above).
interface FurinDeferredRegistry {
  _chunks: Record<string, { a: 0 | 1; v: SerovalNode }>;
  _deferredKeys: string[];
  _resolvers: Record<string, {
    promise: Promise<unknown>;
    reject: (reason: unknown) => void;
    resolve: (value: unknown) => void;
  }>;
  getPromise: (key: string) => Promise<unknown>;
  reject: (key: string, chunk: SerovalNode) => void;
  resolve: (key: string, chunk: SerovalNode) => void;
}
interface FurinRouteFrameStream {
  stream: (initial: string) => ReadableStream<Uint8Array>;
}
const __deferred = (window as unknown as { __FURIN_DEFERRED__?: FurinDeferredRegistry })
  .__FURIN_DEFERRED__;
const deferredData: Record<string, Promise<unknown>> = {};
if (__deferred && __deferred._chunks) {
  // Patch resolve/reject so any chunks that arrive AFTER this entry has run
  // settle immediately. The previous version stored late chunks in _chunks
  // when no resolver was registered yet, but the drain loop below only runs
  // ONCE at hydrate time — so any chunk landing after the drain would stay
  // orphaned and the corresponding Await would hang forever. Eagerly creating
  // the resolver via getPromise() fixes the race.
  __deferred.resolve = (key: string, chunk: SerovalNode) => {
    __deferred.getPromise(key);
    __deferred._resolvers[key].resolve(fromCrossJSON(chunk, {}));
  };
  __deferred.reject = (key: string, chunk: SerovalNode) => {
    __deferred.getPromise(key);
    __deferred._resolvers[key].reject(fromCrossJSON(chunk, {}));
  };
    for (const key of Object.keys(__deferred._chunks)) {
      const entry = __deferred._chunks[key] as { a: 0 | 1; v: SerovalNode };
      const p = __deferred.getPromise(key) as Promise<unknown>;
      const resolver = __deferred._resolvers[key];
      const value = fromCrossJSON(entry.v, {});
      if (entry.a === 0) {
        resolver.resolve(value);
      } else {
        resolver.reject(value);
      }
      deferredData[key] = p;
    }
    for (const key of __deferred._deferredKeys ?? []) {
      if (!(key in deferredData)) {
        deferredData[key] = __deferred.getPromise(key) as Promise<unknown>;
      }
    }
    // Keys that have a resolver (getPromise was called by <Await>) but no
    // chunk yet (the late <script> hasn't arrived) still need a Promise entry
    // so the hydration data record is complete.
    for (const key of Object.keys(__deferred._resolvers ?? {})) {
      if (!(key in deferredData)) {
        deferredData[key] = __deferred.getPromise(key) as Promise<unknown>;
      }
    }
  }
// Eagerly load only the current page module for initial hydration.
// All other pages are loaded on demand when the user navigates to them.
// Wrapped in an async IIFE to avoid top-level await, which causes Bun's HTML
// bundler to misidentify which chunk to reference as the entry in index.html.
(async () => {
  if (frameTemplate) {
    const payload = frameTemplate.content.textContent || "";
    const routeFrameStream = (window as unknown as { __FURIN_ROUTE_FRAME_STREAM__?: FurinRouteFrameStream })
      .__FURIN_ROUTE_FRAME_STREAM__;
    const parsed = await parseDeferredNdjson(
      routeFrameStream ? routeFrameStream.stream(payload) : new Blob([payload]).stream(),
      undefined
    );
    loaderData = { ...parsed.syncData, ...parsed.deferredPromises };
  }
  let app;
  const failure = findRouteFailure(loaderData);
  if (_match) {
    const _mod = await _match.load();
    const match = {
      ..._match,
      component: _mod.default.component,
      pageRoute: _mod.default._route,
      segmentBoundaries: _mod.segmentBoundaries ?? _match.segmentBoundaries,
    };

    app = createElement(RouterProvider, {
      routes,
      root,
      initialMatch: match,
      initialData: { ...loaderData, ...deferredData },
      initialDigest: failure?.status === "error" ? failure.error.digest : undefined,${routerProviderDefaults}
    } as any);
  } else if (failure?.status === "notFound") {
    // Direct load to an unknown URL. The server sent the root not-found UI
    // already rendered into the DOM. Mount RouterProvider with a null match
    // so the provider boots into its not-found branch, hydrating that exact
    // tree INSIDE a live RouterContext. Without this, Links in the 404 UI
    // (e.g. the default screen's "Go Home" button) hit the useRouter()
    // fallback that does a full window.location assignment — a jarring reload.
    app = createElement(RouterProvider, {
      routes,
      root,
      initialMatch: null,
      initialData: loaderData,
      initialDigest: undefined,${routerProviderDefaults}
    } as any);
  } else {
    // A removed active route has no match in the new development manifest.
    // Reload its document so the server can render the current 404 response.
    if (import.meta.hot && (window as unknown as { __FURIN_ROOT__?: unknown }).__FURIN_ROOT__) {
      window.location.reload();
      return;
    }
    // No match and no 404 signal — either the client bundle is out of sync
    // with the server (stale deploy) or the server returned something we
    // don't know how to hydrate. Bail loudly; the page stays static.
    log.error({ action: "hydrate_no_match", pathname });
    if (import.meta.hot) throw new Error(\`[furin] No client route matches \${pathname}; the page stays static.\`);
    return;
  }
  app = createElement(DocumentProvider, { value: documentState }, app);

  if (import.meta.hot) {
    // Dev mode — preserve root across HMR using a window global.
    // window is the only object that survives Bun's module re-evaluation.
    // biome-ignore lint/suspicious/noExplicitAny: dev-only HMR global
    const existingRoot = (window as any).__FURIN_ROOT__;
    const hmrWindow = window as unknown as {
      __FURIN_HMR_UPDATE__?: (
        sourcePath: string,
        component: (props: never) => ReactNode,
        dataChanged: boolean
      ) => Promise<void>;
    };
    hmrWindow.__FURIN_HMR_UPDATE__ = async (sourcePath, component, dataChanged) => {
      const commitComponent = () => {
        const componentKeySuffix = ":" + sourcePath;
        for (const key of hotComponentRegistry.keys()) {
          if (key.endsWith(componentKeySuffix)) {
            updateHotComponent(hotComponentRegistry, key, component);
          }
        }
      };
      const refresh = (window as unknown as {
        __FURIN_HMR_REFRESH__?: (
          beforeCommit: (() => void) | undefined,
          dataChanged: boolean
        ) => Promise<void>;
      }).__FURIN_HMR_REFRESH__;
      if (refresh) {
        await refresh(commitComponent, dataChanged);
        return;
      }
      window.location.reload();
    };
    if (existingRoot) {
      // The initialData embedded in the DOM is stale (from the original SSR).
      // Prepare fresh loader data, then publish it with the new module in the
      // same React commit. If the router effect is not installed yet, reconcile
      // the module directly; this branch only occurs during initial boot.
      const hmrRefresh = (window as unknown as {
        __FURIN_HMR_REFRESH__?: (
          beforeCommit: (() => void) | undefined,
          dataChanged: boolean
        ) => Promise<void>;
      }).__FURIN_HMR_REFRESH__;
      if (hmrRefresh) {
        await hmrRefresh(() => existingRoot.render(app), true);
      } else {
        existingRoot.render(app);
      }
    } else {
      // First load — the root layout owns the server-rendered document.
      const root = hydrateRoot(document, app);
      // biome-ignore lint/suspicious/noExplicitAny: dev-only HMR global
      (window as any).__FURIN_ROOT__ = root;
    }
  } else {
    hydrateRoot(document, app);
  }

  log.info({ action: "hydrate_complete", pathname });
})().catch((err: unknown) => {
  log.error({ action: "hydrate_failed", pathname, error: String(err) });
  if (import.meta.hot) console.error("[furin] Hydration failed:", err);
  window.dispatchEvent(
    new CustomEvent("furin:client-error", { detail: { error: err, phase: "hydrate" } })
  );
});
`;
}

interface DevRouteTypesApp {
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
  return writeRouteTypes(
    live.find(([appPrefix]) => appPrefix === "")?.[1].routes ?? [],
    projectRoot,
    live.map(([appPrefix, { pagesDir, style }]) => ({ pagesDir, prefix: appPrefix, style }))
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
  }: BuildClientOptions & { pages: { pagesDir: string; style: RouteStyle }; prefix: string },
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
    generateHydrateEntry(routes, rootLayout, basePath, clientLogging) + serverVersion;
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
