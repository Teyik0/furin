import { createElement, type ReactElement, type ReactNode } from "react";
import type { hydrateRoot, Root } from "react-dom/client";
import { fromCrossJSON, type SerovalNode } from "seroval";
import { parseDeferredNdjson } from "../shared/deferred-ndjson.ts";
import { findRouteFailure } from "../shared/route-matches.ts";
import { watchSearchReads } from "../shared/search-reads.ts";
import { DocumentProvider, type DocumentState } from "./document.tsx";
import {
  type HotComponentRegistry,
  reconcileHotComponentRegistry,
  updateHotComponent,
} from "./hmr.ts";
import type { RuntimeData, RuntimeRoute } from "./internal/runtime-types.ts";
import { RouterProvider } from "./router/provider.tsx";
import type { ClientRoute, RouterProviderProps } from "./router/types.ts";

type ClientComponent<Props> = (props: Props) => ReactNode;

/** Wraps a route component so a hot update swaps it without remounting. */
export type HotComponent = <Props>(
  key: string,
  component: ClientComponent<Props>
) => ClientComponent<Props>;

interface HydrationLogFields {
  action: string;
  error?: string;
  pathname: string;
}

/** The subset of evlog's `log` the hydration runtime writes to. */
export interface HydrationLog {
  error: (fields: HydrationLogFields) => void;
  info: (fields: HydrationLogFields) => void;
}

// ── Deferred data hydration ─────────────────────────────────────────────────
// window.__FURIN_DEFERRED__ is injected by the server when a loader returns
// defer(). It carries:
//   - _chunks: raw CrossJSON chunks keyed by field name (from late <script> tags)
// We deserialise each chunk with fromCrossJSON and create a Promise so <Await>
// components receive a proper resolved Promise instead of the raw CrossJSON node.
// Sync loader fields live exclusively in __FURIN_DATA__.
interface FurinDeferredRegistry {
  _chunks: { [key: string]: { a: 0 | 1; v: SerovalNode } };
  _deferredKeys: string[];
  _resolvers: {
    [key: string]: {
      promise: Promise<unknown>;
      reject: (reason: unknown) => void;
      resolve: (value: unknown) => void;
    };
  };
  getPromise: (key: string) => Promise<unknown>;
  reject: (key: string, chunk: SerovalNode) => void;
  resolve: (key: string, chunk: SerovalNode) => void;
}

interface FurinRouteFrameStream {
  stream: (initial: string) => ReadableStream<Uint8Array>;
}

type HmrRefresh = (beforeCommit: (() => void) | undefined, dataChanged: boolean) => Promise<void>;

/** Window globals shared with the server-rendered document and across HMR re-evaluations. */
interface FurinWindow {
  __FURIN_DEFERRED__?: FurinDeferredRegistry;
  __FURIN_HMR_REFRESH__?: HmrRefresh;
  __FURIN_HMR_UPDATE__?: (
    sourcePath: string,
    component: ClientComponent<never>,
    dataChanged: boolean
  ) => Promise<void>;
  __FURIN_HOT_COMPONENTS__?: HotComponentRegistry;
  // window is the only object that survives Bun's module re-evaluation.
  __FURIN_ROOT__?: Root;
  __FURIN_ROUTE_FRAME_STREAM__?: FurinRouteFrameStream;
}

function furinWindow(): FurinWindow {
  return window as unknown as FurinWindow;
}

/**
 * Development-only hydration behaviour. The generated entry passes it as
 * `import.meta.hot ? devHydration : undefined`, so production bundles drop it.
 */
export const devHydration = {
  hotComponent: updateHotComponent,
  /** Prints a hydration failure for the developer. */
  failed(error: unknown): void {
    console.error("[furin] Hydration failed:", error);
  },
  /** Mounts the app, preserving the React root across HMR re-evaluations. */
  async mount(
    app: ReactElement,
    registry: HotComponentRegistry,
    hydrate: typeof hydrateRoot
  ): Promise<Root> {
    const hmrWindow = furinWindow();
    const existingRoot = hmrWindow.__FURIN_ROOT__;
    hmrWindow.__FURIN_HMR_UPDATE__ = async (sourcePath, component, dataChanged) => {
      const commitComponent = () => {
        const componentKeySuffix = `:${sourcePath}`;
        for (const key of registry.keys()) {
          if (key.endsWith(componentKeySuffix)) {
            updateHotComponent(registry, key, component);
          }
        }
      };
      const refresh = hmrWindow.__FURIN_HMR_REFRESH__;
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
      const hmrRefresh = hmrWindow.__FURIN_HMR_REFRESH__;
      if (hmrRefresh) {
        await hmrRefresh(() => existingRoot.render(app), true);
      } else {
        existingRoot.render(app);
      }
      return existingRoot;
    }
    // First load — the root layout owns the server-rendered document.
    hmrWindow.__FURIN_ROOT__ = hydrate(document, app);
    return hmrWindow.__FURIN_ROOT__;
  },
  /** A route the dev manifest no longer has: the page stays static, loudly. */
  noMatch(pathname: string): never {
    throw new Error(`[furin] No client route matches ${pathname}; the page stays static.`);
  },
};

export type DevHydration = typeof devHydration;

export interface HydrateAppOptions {
  /** Every hot component key of this manifest; stale registry entries are dropped. */
  activeHotKeys: readonly string[];
  /** Sub-path prefix for static deployments (e.g. "/furin"), or "". */
  basePath: string;
  dev: DevHydration | undefined;
  /**
   * `hydrateRoot` from `react-dom/client`, imported by the generated entry:
   * this module is reachable from `@teyik0/furin/client/internal`, which must stay
   * importable before a DOM exists (react-dom/client reads it on import).
   */
  hydrateRoot: typeof hydrateRoot;
  /** `furin({ i18n })`: page URLs start with their locale. */
  i18n: boolean;
  /** evlog's `log` when client logging is on. */
  log: HydrationLog | undefined;
  rootKey: string;
  /** The `route` export of the root layout module. */
  rootRoute: RuntimeRoute & { component: ClientComponent<RuntimeData & { children: ReactNode }> };
  /** Builds the client route table, specific routes first. */
  routes: (root: RuntimeRoute, hotComponent: HotComponent) => ClientRoute[];
}

/**
 * Strips `basePath` only when it matches on a path boundary (prevents "/furin"
 * from matching "/furinity/foo"). Route regexes accept the same trailing slash
 * as native Elysia routes, and catch-all tails are preserved, including the
 * empty tail in "/docs/".
 */
function logicalPathname(pathname: string, basePath: string): string {
  return basePath &&
    pathname.startsWith(basePath) &&
    (pathname.length === basePath.length || pathname[basePath.length] === "/")
    ? pathname.slice(basePath.length) || "/"
    : pathname;
}

function parseJsonScript(element: HTMLElement | null): RuntimeData {
  return element ? JSON.parse(element.textContent || "{}") : {};
}

function readDocumentState(
  dataEl: HTMLElement | null,
  syncEl: HTMLElement | null,
  frameTemplate: HTMLTemplateElement | null
): DocumentState {
  const routeStylesEl = document.getElementById("__FURIN_STYLES__");
  const entryEl = document.querySelector<HTMLScriptElement>("script[data-furin-entry][src]");
  return {
    assets: {
      buildId:
        document.querySelector('meta[name="furin-build-id"]')?.getAttribute("content") ?? undefined,
      entryModule: entryEl?.getAttribute("src") ?? undefined,
      extensionErrorFilterScript:
        document.querySelector("[data-furin-extension-error-filter]")?.textContent ?? undefined,
      faviconHref: document.querySelector('link[rel="icon"]')?.getAttribute("href") ?? undefined,
      frameworkModules: Array.from(
        document.querySelectorAll("script[data-furin-framework-module][src]")
      )
        .map((script) => script.getAttribute("src") ?? "")
        .filter(Boolean),
      routeStyles: routeStylesEl ? JSON.parse(routeStylesEl.textContent || "{}") : undefined,
      staticMode: document.querySelector('meta[name="furin-mode"][content="static"]') !== null,
      stylesheets: Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
        .map((link) => link.getAttribute("href") ?? "")
        .filter(Boolean),
    },
    dataJson: dataEl?.textContent ?? undefined,
    head: parseJsonScript(document.getElementById("__FURIN_HEAD__")),
    nonce: entryEl?.nonce || undefined,
    routeFrames: frameTemplate?.hasAttribute("data-furin-document-state")
      ? (frameTemplate.content.textContent ?? "")
      : undefined,
    syncJson: syncEl?.textContent ?? undefined,
  } as DocumentState;
}

function readDeferredData(): { [key: string]: Promise<unknown> } {
  const deferred = furinWindow().__FURIN_DEFERRED__;
  const deferredData: { [key: string]: Promise<unknown> } = {};
  if (!deferred?._chunks) {
    return deferredData;
  }
  // Patch resolve/reject so any chunks that arrive AFTER this entry has run
  // settle immediately. The drain loop below only runs ONCE at hydrate time,
  // so a chunk landing after it would stay orphaned and its Await would hang
  // forever. Eagerly creating the resolver via getPromise() fixes the race.
  deferred.resolve = (key, chunk) => {
    deferred.getPromise(key);
    deferred._resolvers[key]?.resolve(fromCrossJSON(chunk, {}));
  };
  deferred.reject = (key, chunk) => {
    deferred.getPromise(key);
    deferred._resolvers[key]?.reject(fromCrossJSON(chunk, {}));
  };
  for (const [key, entry] of Object.entries(deferred._chunks)) {
    const promise = deferred.getPromise(key);
    const resolver = deferred._resolvers[key];
    const value = fromCrossJSON(entry.v, {});
    if (entry.a === 0) {
      resolver?.resolve(value);
    } else {
      resolver?.reject(value);
    }
    deferredData[key] = promise;
  }
  // Keys that have a resolver (getPromise was called by <Await>) but no chunk
  // yet (the late <script> hasn't arrived) still need a Promise entry so the
  // hydration data record is complete.
  for (const key of [...deferred._deferredKeys, ...Object.keys(deferred._resolvers)]) {
    if (!(key in deferredData)) {
      deferredData[key] = deferred.getPromise(key);
    }
  }
  return deferredData;
}

function hydrateDocument(options: HydrateAppOptions, pathname: string): Promise<Root | undefined> {
  const { basePath, dev, log } = options;
  const registry = (furinWindow().__FURIN_HOT_COMPONENTS__ ??= new Map());
  reconcileHotComponentRegistry(registry, new Set(options.activeHotKeys));
  const hotComponent: HotComponent = (key, component) =>
    dev ? dev.hotComponent(registry, key, component) : component;
  const rootComponent = hotComponent(options.rootKey, options.rootRoute.component);
  const root = { ...options.rootRoute, component: rootComponent, layout: rootComponent };
  const routes = options.routes(root, hotComponent);

  const initialRoute = routes.find((route) => route.regex.test(pathname));

  // The server-embedded loader payload carries normal loader props under
  // arbitrary keys, and __furinMatches, one match per route segment. A failed
  // match carries the error digest when SSR caught an error, or the not-found
  // payload when the server rendered the catch-all not-found (direct load to
  // an unknown URL) OR a matched loader threw notFound(). The latter still has
  // an initial route; the former does not, so the two cases fork below.
  const dataEl = document.getElementById("__FURIN_DATA__");
  const frameTemplate = document.getElementById(
    "__FURIN_ROUTE_FRAMES__"
  ) as HTMLTemplateElement | null;
  let loaderData = parseJsonScript(dataEl);
  const syncEl = document.getElementById("__FURIN_SYNC__");
  const syncConfig = parseJsonScript(syncEl);
  const documentState = readDocumentState(dataEl, syncEl, frameTemplate);
  const deferredData = readDeferredData();
  const providerDefaults = {
    autoRefresh: true,
    basePath,
    i18n: options.i18n,
    defaultPreload: "intent",
    defaultPreloadDelay: 50,
    defaultPreloadStaleTime: 30_000,
    prefetchCacheSize: 50,
    syncCursor: typeof syncConfig.cursor === "string" ? syncConfig.cursor : undefined,
    syncPath: typeof syncConfig.path === "string" ? syncConfig.path : undefined,
    syncUrl: typeof syncConfig.url === "string" ? syncConfig.url : undefined,
  } satisfies Partial<RouterProviderProps>;

  const mount = async (): Promise<Root | undefined> => {
    if (frameTemplate) {
      const payload = frameTemplate.content.textContent || "";
      const routeFrameStream = furinWindow().__FURIN_ROUTE_FRAME_STREAM__;
      const parsed = await parseDeferredNdjson(
        routeFrameStream ? routeFrameStream.stream(payload) : new Blob([payload]).stream(),
        undefined
      );
      loaderData = { ...parsed.syncData, ...parsed.deferredPromises };
    }
    let app: ReactElement;
    const failure = findRouteFailure(loaderData);
    if (initialRoute) {
      const loaded = await initialRoute.load();
      const initialData = { ...loaderData, ...deferredData };
      watchSearchReads(initialData);
      app = createElement(RouterProvider, {
        ...providerDefaults,
        initialData,
        initialDigest: failure?.status === "error" ? failure.error.digest : undefined,
        initialMatch: {
          ...initialRoute,
          component: loaded.default.component,
          pageRoute: loaded.default._route,
          segmentBoundaries: loaded.segmentBoundaries ?? initialRoute.segmentBoundaries,
        },
        root,
        routes,
      });
    } else if (failure?.status === "notFound") {
      // Direct load to an unknown URL. The server sent the root not-found UI
      // already rendered into the DOM. Mount RouterProvider with a null match
      // so the provider boots into its not-found branch, hydrating that exact
      // tree INSIDE a live RouterContext. Without this, Links in the 404 UI
      // (e.g. the default screen's "Go Home" button) hit the useRouter()
      // fallback that does a full window.location assignment — a jarring reload.
      app = createElement(RouterProvider, {
        ...providerDefaults,
        initialData: loaderData,
        initialDigest: undefined,
        initialMatch: null,
        root,
        routes,
      });
    } else {
      // A removed active route has no match in the new development manifest.
      // Reload its document so the server can render the current 404 response.
      if (dev && furinWindow().__FURIN_ROOT__) {
        window.location.reload();
        return;
      }
      // No match and no 404 signal — either the client bundle is out of sync
      // with the server (stale deploy) or the server returned something we
      // don't know how to hydrate. Bail loudly; the page stays static.
      log?.error({ action: "hydrate_no_match", pathname });
      dev?.noMatch(pathname);
      return;
    }
    app = createElement(DocumentProvider, { value: documentState }, app);

    const reactRoot = dev
      ? await dev.mount(app, registry, options.hydrateRoot)
      : options.hydrateRoot(document, app);
    log?.info({ action: "hydrate_complete", pathname });
    return reactRoot;
  };
  return mount();
}

/**
 * Hydrates the server-rendered document: matches the current URL, eagerly
 * loads only that page module, and mounts `RouterProvider` on the document the
 * root layout owns. Other pages load on demand when the user navigates.
 * Resolves to the React root, or `undefined` when the page stays static.
 */
export function hydrateApp(options: HydrateAppOptions): Promise<Root | undefined> {
  const { basePath, dev, log } = options;
  const pathname = logicalPathname(window.location.pathname, basePath);
  // The executor also catches a synchronous throw, such as a malformed JSON script.
  return new Promise<Root | undefined>((resolve) =>
    resolve(hydrateDocument(options, pathname))
  ).catch((error: unknown): undefined => {
    log?.error({ action: "hydrate_failed", error: String(error), pathname });
    dev?.failed(error);
    window.dispatchEvent(
      new CustomEvent("furin:client-error", { detail: { error, phase: "hydrate" } })
    );
  });
}
