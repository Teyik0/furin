import { log } from "evlog";
import type React from "react";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { localeOfHref } from "../../shared/i18n.ts";
import { type DeferredQueryValue, projectDeferredQueryData } from "../../shared/query-bindings.ts";
import { findRouteFailure } from "../../shared/route-matches.ts";
import type { SearchParamsInput } from "../../shared/search-params.ts";
import type { QuerySeed } from "../../shared/sync-query.ts";
import { collectRouteChainFromRoute } from "../../shared/utils/index.ts";
import { setBrowserSyncAuthentication } from "../browser-events.ts";
import { DocumentProvider, useDocumentState } from "../document.tsx";
import { setBrowserLocaleSource } from "../locale.ts";
import { QueryStoreContext } from "../query.tsx";
import { QueryStore, receiveQueryHandoffs } from "../query-store.ts";
import { resolveRouteElement } from "../route-element.tsx";
import { createInvalidationRefresh } from "../sync-catch-up.ts";
import { buildRouterTree } from "./boundary-tree.tsx";
import { RouterStoreContext } from "./context.ts";
import { settleLayouts } from "./layout-keep.ts";
import {
  applyRevalidateHeader,
  normalizeHref,
  shouldAutoRefreshPath,
  shouldInterceptClick,
  toLogical,
} from "./link-utils.ts";
import {
  NavigationController,
  type NavigationControllerConfig,
  type NavigationSnapshot,
} from "./navigation-controller.ts";
import { createOptimisticRuntime, registerOptimisticRuntime } from "./optimistic.ts";
import { fetchPageState } from "./page-fetch.ts";
import { resolvePendingScreen } from "./pending.ts";
import { activateRouteStyles } from "./route-styles.ts";
import { createSearchStore, SearchStoreContext } from "./search-store.ts";
import { detectStaticMode } from "./spa-response.ts";
import type {
  ClientRoute,
  ClientSegmentBoundary,
  RouterProviderProps,
  RouterStore,
  StableRouter,
} from "./types.ts";
import { useFetchInterception } from "./use-fetch-interception.ts";
import { useHistorySync } from "./use-history-sync.ts";
import { useHmrRefresh } from "./use-hmr-refresh.ts";
import { useRouteAnnouncer } from "./use-route-announcer.ts";
import { useSyncStream } from "./use-sync-stream.ts";

const EMPTY_SEARCH: SearchParamsInput = {};

/** Where the store keeps a seed: a local read lives under this window's origin. */
function seedReadUrl(seed: QuerySeed): string {
  if (seed.local && typeof window !== "undefined") {
    const original = new URL(seed.url);
    return new URL(original.pathname + original.search, window.location.origin).href;
  }
  return seed.url;
}

/**
 * Root-owned boundary for the "no client route matched" 404 path. When an
 * unknown URL is navigated to, the server's `renderRootNotFound` handles it —
 * the root `.notFound()` (depth 0) is the correct component to render inline
 * instead of doing a full-page reload.
 */
function findRootBoundaries(routes: ClientRoute[]): ClientSegmentBoundary[] | undefined {
  for (const route of routes) {
    const depth0 = route.segmentBoundaries?.find((b) => b.depth === 0 && b.isRoot !== false);
    if (depth0) {
      return [depth0];
    }
  }
}

/** The data of the queries at `urls`, as an external store whose snapshot changes only with it. */
function subscribeSeeds(queries: QueryStore, urls: readonly string[]) {
  let last: unknown[] = [];
  return {
    read: () => {
      const next = urls.map((url) => queries.snapshot(url).data);
      if (next.length !== last.length || next.some((data, index) => data !== last[index])) {
        last = next;
      }
      return last;
    },
    subscribe: (listener: () => void) => {
      const unsubscribes = urls.map((url) => queries.subscribe(url, listener));
      return () => {
        for (const unsubscribe of unsubscribes) {
          unsubscribe();
        }
      };
    },
  };
}

export function RouterProvider({
  routes,
  root,
  initialMatch,
  initialData,
  initialDigest,
  autoRefresh,
  basePath,
  i18n,
  defaultPreload,
  defaultPreloadDelay,
  defaultPreloadStaleTime,
  prefetchCacheSize,
  syncCursor,
  syncPath,
  syncUrl,
}: RouterProviderProps): React.ReactElement {
  const initialDocumentState = useDocumentState();
  const [queries] = useState(() => {
    const store = new QueryStore(
      typeof window === "undefined" ? undefined : window.location.origin,
      undefined
    );
    store.hydrate(
      (initialData.__furinQueries as QuerySeed[] | undefined) ?? [],
      typeof window === "undefined" ? undefined : window.location.origin
    );
    if (typeof window !== "undefined") {
      receiveQueryHandoffs(store);
    }
    return store;
  });
  // Initial snapshot. Like a navigation response, the payload's matches are
  // the only source of the route failure. When `initialMatch` is `null`, they
  // MUST carry a not-found match — the provider boots into the inline 404 UI.
  const [initialSnapshot] = useState<NavigationSnapshot>(() => {
    const failure = findRouteFailure(initialData);
    const { layoutStamps } = settleLayouts(initialData, undefined, {
      generation: 0,
      loadedAt: Date.now(),
    });
    return {
      // The LOGICAL path (basePath stripped) so Link active-state detection works
      // with route patterns that never include the basePath prefix.
      href:
        typeof window === "undefined"
          ? "/"
          : normalizeHref(toLogical(window.location.pathname, basePath)) + window.location.search,
      isNavigating: false,
      resetVersion: 0,
      state: {
        data: Object.fromEntries(
          Object.entries(initialData).filter(([key]) => key !== "__furinQueries")
        ),
        querySeeds: initialData.__furinQueries as QuerySeed[] | undefined,
        hydrateQueries: queries.captureHydration(),
        error: failure?.status === "error" ? failure.error : undefined,
        layoutStamps,
        head: initialDocumentState?.head,
        match: initialMatch,
        notFound: failure?.status === "notFound" ? failure.error : undefined,
      },
    };
  });
  const optimisticSnapshot = useRef({
    href: initialSnapshot.href,
    loaded: initialSnapshot.state.match !== null,
    pattern: initialSnapshot.state.match?.pattern,
  });
  const syncResponse = useRef<
    ((response: Response | undefined, optimistic: boolean) => void) | undefined
  >(undefined);
  // biome-ignore lint/nursery/useReactCompiler: the runtime reads these refs only from its callbacks, after render.
  const [optimisticRuntime] = useState(() =>
    createOptimisticRuntime({
      basePath,
      queries,
      snapshot: () => optimisticSnapshot.current,
      onResponse: (response, optimistic) => syncResponse.current?.(response, optimistic),
    })
  );
  /**
   * Cached at boot from `<meta name="furin-mode">`. Drives the SPA-nav data
   * fetch URL: the page URL with `?_furin=data` for SSR/ISR/dev, per-route
   * `__furin_data.ndjson` for static exports.
   */
  const [staticMode] = useState(detectStaticMode);
  const rootBoundaries = useMemo(() => findRootBoundaries(routes), [routes]);
  const navigationConfig = useMemo<NavigationControllerConfig>(
    () => ({
      basePath,
      defaultStaleTime: defaultPreloadStaleTime,
      fetchPage: ({ currentMatch, generation, hmrRefresh, href, keep, signal }) =>
        fetchPageState(
          {
            basePath,
            captureHydration: () => queries.captureHydration(),
            currentMatch,
            rootBoundaries,
            routes,
            staticMode,
          },
          href,
          signal,
          hmrRefresh,
          { generation, keep }
        ),
      maxCacheSize: prefetchCacheSize,
      resolvePending: ({ currentMatch, href }) => resolvePendingScreen(routes, href, currentMatch),
    }),
    [
      basePath,
      defaultPreloadStaleTime,
      prefetchCacheSize,
      queries,
      rootBoundaries,
      routes,
      staticMode,
    ]
  );
  const [controller] = useState(
    () =>
      new NavigationController({
        config: navigationConfig,
        initial: initialSnapshot,
        optimistic: optimisticRuntime,
      })
  );
  useLayoutEffect(() => {
    controller.configure(navigationConfig);
  }, [controller, navigationConfig]);
  const navigation = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const { href: currentHref, isNavigating, resetVersion: boundaryResetVersion, state } = navigation;
  const { navigate, refresh, invalidatePath: invalidatePrefetch } = controller;
  // `getLocale()` reads the committed URL, so a page reads its own locale while it renders.
  useState(() => setBrowserLocaleSource(() => localeOfHref(i18n, controller.getSnapshot().href)));
  const prefetch = useCallback(
    (href: string, opts: { search?: SearchParamsInput; staleTime?: number } | undefined) => {
      controller.prefetch(href, opts?.staleTime, opts?.search);
    },
    [controller]
  );

  useLayoutEffect(() => {
    // The boot seeds were hydrated with the store; only deferred ones arrive later.
    if (state.hydrateQueries === initialSnapshot.state.hydrateQueries) {
      return;
    }
    state.hydrateQueries?.(
      state.querySeeds ?? [],
      typeof window === "undefined" ? undefined : window.location.origin
    );
  }, [initialSnapshot, state.hydrateQueries, state.querySeeds]);
  const resolvedQueries = useRef(new WeakMap<Promise<unknown>, DeferredQueryValue>());
  const [deferredRevision, setDeferredRevision] = useState(0);
  useEffect(() => {
    const hydrated = new Set(state.querySeeds?.map((seed) => seed.url));
    let disposed = false;
    for (const promise of Object.values(state.data)) {
      if (!(promise instanceof Promise)) {
        continue;
      }
      promise.then(
        (value: unknown) => {
          if (disposed) {
            return;
          }
          resolvedQueries.current.set(promise, { value });
          const seeds = (state.querySeeds ?? []).filter((seed) => !hydrated.has(seed.url));
          state.hydrateQueries?.(seeds, window.location.origin);
          for (const seed of seeds) {
            hydrated.add(seed.url);
          }
          setDeferredRevision((revision) => revision + 1);
        },
        () => undefined
      );
    }
    return () => {
      disposed = true;
    };
  }, [state.data, state.querySeeds, state.hydrateQueries]);
  useLayoutEffect(() => {
    optimisticSnapshot.current = {
      href: currentHref,
      loaded: state.match !== null && !(state.error || state.notFound),
      pattern: state.match?.pattern,
    };
  }, [currentHref, state.match, state.error, state.notFound]);
  useSyncExternalStore(optimisticRuntime.subscribe, optimisticRuntime.revision, () => 0);
  // Only the page's own seeded queries re-render the route tree, and only when their data changes.
  // Joined, so seeds that deferred values append to the same array as they resolve resubscribe.
  const seedUrls = (state.querySeeds ?? []).map(seedReadUrl).join("\n");
  const seedStore = useMemo(
    () => subscribeSeeds(queries, seedUrls === "" ? [] : seedUrls.split("\n")),
    [queries, seedUrls]
  );
  const seedData = useSyncExternalStore(seedStore.subscribe, seedStore.read, seedStore.read);
  useEffect(() => registerOptimisticRuntime(optimisticRuntime), [optimisticRuntime]);
  const resolvedSearch = (state.data.query as SearchParamsInput | undefined) ?? EMPTY_SEARCH;

  const [searchStore] = useState(() =>
    createSearchStore({
      currentHref,
      currentPattern: state.match?.pattern,
      navigate,
      search: resolvedSearch,
      searchRoutes: routes,
    })
  );
  const searchSnapshot = useMemo(
    () => ({
      currentHref,
      currentPattern: state.match?.pattern,
      navigate,
      search: resolvedSearch,
      searchRoutes: routes,
    }),
    [currentHref, state.match?.pattern, navigate, resolvedSearch, routes]
  );

  useLayoutEffect(() => {
    searchStore.setSnapshot(searchSnapshot);
    searchStore.flush();
  }, [searchStore, searchSnapshot]);

  const invalidationRefresh = useMemo(
    () =>
      createInvalidationRefresh({
        onError: (error) => {
          log.warn({ action: "sync_refresh_failed", error: String(error) });
        },
        refresh: async () => {
          await controller.waitForUserNavigation();
          await controller.refresh(undefined);
        },
      }),
    [controller]
  );

  useLayoutEffect(() => {
    syncResponse.current = (response, optimistic) => {
      const invalidated: Array<{ path: string; type: "page" | "layout" }> = [];
      if (
        response &&
        (response.url === "" || new URL(response.url).origin === window.location.origin)
      ) {
        applyRevalidateHeader(response.headers, (path, type) => {
          const resolvedType = type ?? "page";
          invalidatePrefetch(path, resolvedType);
          invalidated.push({ path, type: resolvedType });
        });
      }
      if (
        optimistic ||
        (autoRefresh && shouldAutoRefreshPath(optimisticSnapshot.current.href, invalidated))
      ) {
        invalidationRefresh.run();
      }
    };
    return () => {
      syncResponse.current = undefined;
    };
  }, [autoRefresh, invalidatePrefetch, invalidationRefresh]);

  useHmrRefresh(controller);
  useHistorySync(controller, navigation);
  useRouteAnnouncer(currentHref);

  // Intercept clicks on native <a> tags so that internal links (including
  // those rendered by MDX, CMS content, or third-party components) participate
  // in SPA navigation instead of triggering full-page reloads.
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handler = (e: MouseEvent) => {
      if (e.defaultPrevented) {
        return;
      }
      const anchor = (e.target as HTMLElement).closest("a");
      if (!(anchor instanceof HTMLAnchorElement)) {
        return;
      }
      // Ignore Furin Link anchors — they handle their own navigation via
      // LinkInteractive.handleClick.
      if (anchor.closest("a[data-furin-link]")) {
        return;
      }
      const logicalHref = shouldInterceptClick(anchor, e, basePath, window.location.origin);
      if (logicalHref === null) {
        return;
      }
      // Don't capture a link that matches no local route: it may belong to a
      // sibling furin app mounted under a different basePath. Let the browser
      // navigate; the server routes it to the correct app.
      const logicalPathname = new URL(logicalHref, window.location.origin).pathname;
      const hasConcreteMatch = routes.some(
        (route) => !route.pattern.split("/").includes("*") && route.regex.test(logicalPathname)
      );
      if (!hasConcreteMatch) {
        return;
      }
      e.preventDefault();
      navigate(logicalHref, undefined);
    };
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [navigate, basePath, routes]);

  useFetchInterception({
    autoRefresh,
    basePath,
    invalidatePath: invalidatePrefetch,
    invalidationRefresh,
  });
  useSyncStream({
    autoRefresh,
    basePath,
    controller,
    invalidationRefresh,
    queries,
    syncCursor,
    syncPath,
    syncUrl,
  });

  // The query store and resolved deferred promises are mutable sources outside
  // React; seedData and deferredRevision are the keys that invalidate them.
  const queryData = useMemo(
    () =>
      projectDeferredQueryData(
        state.data,
        state.querySeeds ?? [],
        (seed) => queries.snapshot(seedReadUrl(seed)).data,
        // biome-ignore lint/nursery/useReactCompiler: deferredRevision invalidates this read.
        resolvedQueries.current
      ),
    // biome-ignore lint/nursery/useReactCompiler: revisions intentionally key reads of external mutable sources.
    [queries, state.data, state.querySeeds, seedData, deferredRevision]
  );
  const renderedData = optimisticRuntime.project(queryData, currentHref);
  const resetRoute = () => {
    refresh(undefined).catch((err: unknown) => {
      log.error({ action: "boundary_reset_failed", error: String(err) });
    });
  };
  let chain = root ? [root] : [];
  if (state.match) {
    chain = collectRouteChainFromRoute(state.match.pageRoute);
  }
  const pageElement = resolveRouteElement({
    boundaries: state.notFoundBoundaries ?? state.match?.segmentBoundaries ?? rootBoundaries ?? [],
    boundaryOptions: {
      onReset: resetRoute,
      resetKey: `${currentHref}:${boundaryResetVersion}`,
    },
    chain,
    data: renderedData,
    i18n: i18n === true,
    pending: navigation.pending,
    page: state.match
      ? { component: state.match.component, pattern: state.match.pattern }
      : undefined,
    reset: resetRoute,
    rootBoundary: rootBoundaries?.[0],
  });
  // A message that reads getLocale() (Paraglide) has no React dependency, so
  // the React Compiler would keep its old text: a new locale remounts the
  // routes, as Paraglide's setLocale() reloads the page.
  const locale = localeOfHref(i18n, currentHref);
  const routesElement = <Fragment key={locale}>{pageElement}</Fragment>;
  const committedLocale = useRef(locale);
  // An unknown URL keeps the committed match but renders the root not-found.
  const stylesPattern = state.notFoundBoundaries === undefined ? state.match?.pattern : undefined;
  useLayoutEffect(() => {
    if (committedLocale.current === locale) {
      return;
    }
    committedLocale.current = locale;
    // The remounted head links the first page's stylesheets again, active.
    activateRouteStyles(stylesPattern);
  }, [locale, stylesPattern]);

  const stableRouter = useMemo<StableRouter>(
    () => ({
      basePath,
      i18n,
      defaultPreload,
      defaultPreloadDelay,
      defaultPreloadStaleTime,
      invalidatePrefetch,
      navigate,
      prefetch,
      refresh: (options) => {
        setBrowserSyncAuthentication(true);
        return refresh(options);
      },
      searchRoutes: routes,
    }),
    [
      basePath,
      i18n,
      defaultPreload,
      defaultPreloadDelay,
      defaultPreloadStaleTime,
      invalidatePrefetch,
      navigate,
      prefetch,
      refresh,
      routes,
    ]
  );
  const routerStore = useMemo<RouterStore>(
    () => ({
      getCurrentHref: () => controller.getSnapshot().href,
      router: stableRouter,
      subscribe: controller.subscribe,
    }),
    [controller, stableRouter]
  );
  const routerContext = useMemo(
    () => ({
      ...stableRouter,
      currentHref,
      currentPattern: state.match?.pattern,
      isNavigating,
      search: resolvedSearch,
    }),
    [stableRouter, currentHref, state.match?.pattern, isNavigating, resolvedSearch]
  );
  const routerTree = (
    <RouterStoreContext.Provider value={routerStore}>
      <SearchStoreContext.Provider value={searchStore}>
        {buildRouterTree(routerContext, routesElement, {
          digest: initialDigest,
          document: initialDocumentState !== null,
          onReset: () => {
            refresh(undefined).catch((err: unknown) => {
              log.error({ action: "boundary_reset_failed", error: String(err) });
            });
          },
          resetKey: `${currentHref}:${boundaryResetVersion}`,
        })}
      </SearchStoreContext.Provider>
    </RouterStoreContext.Provider>
  );
  if (initialDocumentState === null) {
    return <QueryStoreContext.Provider value={queries}>{routerTree}</QueryStoreContext.Provider>;
  }
  return (
    <DocumentProvider
      value={{
        ...initialDocumentState,
        head: state.head,
      }}
    >
      <QueryStoreContext.Provider value={queries}>{routerTree}</QueryStoreContext.Provider>
    </DocumentProvider>
  );
}
