import type React from "react";
import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { localeOfHref, localizeHref, rememberLocale } from "../shared/i18n.ts";
import {
  findSearchDefaultsForRouteTarget,
  type SearchParamsInput,
} from "../shared/search-params.ts";
import { CLIENT_FALLBACK_ROUTER, RouterContext, useRouterStore } from "./router/context.ts";
import {
  applyLinkParams,
  buildHref,
  logicalTo,
  navigationHrefPolicy,
  normalizeHref,
  resolveTargetSearch,
  shouldInterceptClick,
  stripHashFromHref,
} from "./router/link-utils.ts";
import type {
  LinkBaseProps,
  LinkProps,
  RouterContextValue,
  RouteTo,
  StableRouter,
} from "./router/types.ts";

// ── Link ───────────────────────────────────────────────────────────────────────

/** A URL scheme (any case) or a protocol-relative `//host`: never prefixed with basePath. */
const ABSOLUTE_HREF_RE = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;

interface LinkHref {
  /** Normalized logical href compared with `currentHref`; undefined for absolute URLs. */
  activeHref: string | undefined;
  href: string;
  logicalHref: string;
}

/**
 * Shared href computation used by both LinkInteractive (CSR) and
 * renderLinkElement (SSR). Centralising this keeps the two render paths in sync.
 */
function resolveLinkHref<To extends RouteTo>(
  { to, params, search, hash }: Pick<LinkBaseProps<To>, "to" | "params" | "search" | "hash">,
  router: Pick<StableRouter, "basePath" | "searchRoutes">,
  locale: string | undefined
): LinkHref {
  const resolvedTo = applyLinkParams(
    localizeHref(logicalTo(to as string, router.basePath), locale),
    params as Record<string, string | number> | null | undefined
  );
  const searchDefaults = findSearchDefaultsForRouteTarget(resolvedTo, router.searchRoutes);
  const logicalHref = buildHref(
    resolvedTo,
    search as SearchParamsInput | null | undefined,
    hash,
    searchDefaults
  );
  const logicalHrefWithoutHash = buildHref(
    resolvedTo,
    search as SearchParamsInput | null | undefined,
    undefined,
    searchDefaults
  );
  const isAbsolute = ABSOLUTE_HREF_RE.test(logicalHref);
  const candidateHref = isAbsolute ? logicalHref : router.basePath + logicalHref;
  const href = navigationHrefPolicy(candidateHref, undefined) === "blocked" ? "#" : candidateHref;
  const activeHref = isAbsolute ? undefined : normalizeHref(logicalHrefWithoutHash);
  return { activeHref, href, logicalHref };
}

/** Active-state dependent children and props, shared by both render paths. */
function resolveLinkState<To extends RouteTo>(
  {
    children,
    activeProps,
    inactiveProps,
  }: Pick<LinkBaseProps<To>, "children" | "activeProps" | "inactiveProps">,
  isActive: boolean
): {
  extraProps: React.AnchorHTMLAttributes<HTMLAnchorElement>;
  resolvedChildren: React.ReactNode;
} {
  const resolvedChildren = typeof children === "function" ? children({ isActive }) : children;
  // The computed href stays authoritative, as for the Link's own props.
  const { href: _href, ...extraProps }: React.AnchorHTMLAttributes<HTMLAnchorElement> = {
    ...(inactiveProps && !isActive ? inactiveProps() : {}),
    ...(activeProps ? activeProps({ isActive }) : {}),
  };
  return { extraProps, resolvedChildren };
}

function isSameOriginUrl(url: string): boolean {
  return navigationHrefPolicy(url, window.location.origin) === "internal";
}

/**
 * Full interactive Link — only rendered on the client where hooks are safe.
 * Never rendered during SSR so it's immune to duplicate-React-instance issues
 * that can arise when page modules are loaded via the furin-dev-page virtual
 * namespace (Bun HMR).
 */
function LinkInteractive<To extends RouteTo>({
  to,
  params,
  search,
  hash,
  locale,
  preload,
  preloadDelay,
  preloadStaleTime,
  replace,
  disabled,
  resetScroll,
  shallow,
  activeProps,
  inactiveProps,
  onClick,
  onMouseEnter,
  onMouseLeave,
  onFocus,
  children,
  // @ts-expect-error: defensive strip of accidental href prop passed via spread
  href: _href,
  ...anchorProps
}: LinkBaseProps<To>): React.ReactElement {
  const store = useRouterStore();
  const { router } = store;
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const intentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // logicalHref: route-relative path (no basePath), used for navigation + active state.
  // physicalHref (href): what the browser sees — basePath + logicalHref.
  const currentLocale = useSyncExternalStore(
    store.subscribe,
    () => localeOfHref(router.i18n, store.getCurrentHref()),
    () => localeOfHref(router.i18n, store.getCurrentHref())
  );
  const targetLocale = locale ?? currentLocale;
  const { activeHref, logicalHref, href } = resolveLinkHref(
    { hash, params, search, to },
    router,
    targetLocale
  );
  const logicalPath = localizeHref(logicalTo(to as string, router.basePath), targetLocale);
  // Keyed by `logicalHref`, which encodes `to`, `params` and `search`: inline objects keep one identity.
  const targetSearch = useMemo(
    () =>
      resolveTargetSearch(
        // biome-ignore lint/nursery/useReactCompiler: read through `logicalHref`, see above.
        applyLinkParams(logicalPath, params as Record<string, string | number> | null | undefined),
        search as SearchParamsInput | null | undefined,
        router.searchRoutes
      ),
    // react-doctor-disable-next-line react-doctor/exhaustive-deps
    [logicalHref, router.searchRoutes]
  );
  // Select only this Link's active state so unrelated navigation state
  // (isNavigating, other hrefs, search) does not re-render it.
  const isActive = useSyncExternalStore(
    store.subscribe,
    () => activeHref !== undefined && store.getCurrentHref() === activeHref,
    () => activeHref !== undefined && store.getCurrentHref() === activeHref
  );
  const { resolvedChildren, extraProps } = resolveLinkState(
    { activeProps, children, inactiveProps },
    isActive
  );
  const effectivePreload = preload ?? router.defaultPreload;
  const effectiveDelay = preloadDelay ?? router.defaultPreloadDelay;
  const effectiveStaleTime = preloadStaleTime ?? router.defaultPreloadStaleTime;

  const { prefetch } = router;
  const triggerPrefetch = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) {
      return;
    }
    const target = shouldInterceptClick(
      anchor,
      { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false },
      router.basePath,
      window.location.origin
    );
    // A fragment of the page on screen has nothing to load.
    if (target !== null && stripHashFromHref(target) !== store.getCurrentHref()) {
      prefetch(target, { search: targetSearch, staleTime: effectiveStaleTime });
    }
  }, [prefetch, effectiveStaleTime, router.basePath, store, targetSearch]);

  // "render": preload immediately on mount, and again when the target changes.
  useEffect(() => {
    if (effectivePreload === "render") {
      triggerPrefetch();
    }
    // react-doctor-disable-next-line react-doctor/exhaustive-deps
  }, [effectivePreload, triggerPrefetch, logicalHref]);

  // "viewport": preload when link enters viewport
  useEffect(() => {
    if (effectivePreload !== "viewport" || !anchorRef.current) {
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          triggerPrefetch();
          observer.disconnect();
        }
      },
      { rootMargin: "200px" }
    );
    observer.observe(anchorRef.current);
    return () => observer.disconnect();
    // react-doctor-disable-next-line react-doctor/exhaustive-deps
  }, [effectivePreload, triggerPrefetch, logicalHref]);

  // Clear any pending intent prefetch timer on unmount to avoid leaking
  // setTimeout callbacks between test cases (or across re-renders).
  useEffect(
    () => () => {
      if (intentTimerRef.current !== null) {
        clearTimeout(intentTimerRef.current);
        intentTimerRef.current = null;
      }
    },
    []
  );

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented) {
      return;
    }
    if (disabled) {
      e.preventDefault();
      return;
    }
    if (e.button !== 0) {
      return;
    }
    if (navigationHrefPolicy(logicalHref, window.location.origin) === "blocked") {
      e.preventDefault();
      return;
    }
    const target = shouldInterceptClick(
      e.currentTarget,
      e,
      router.basePath,
      window.location.origin
    );
    if (target === null) {
      return;
    }
    e.preventDefault();
    if (locale !== undefined) {
      rememberLocale(locale);
    }
    // When there is no RouterProvider, fall back to a full-page navigation so
    // the link is still functional (e.g. in storybooks or third-party pages).
    if (typeof window !== "undefined" && router.navigate === CLIENT_FALLBACK_ROUTER.navigate) {
      window.location.assign(href);
      return;
    }
    // navigate() expects the logical href (no basePath prefix).
    router.navigate(target, { replace, resetScroll, search: targetSearch, shallow });
  };

  const handleMouseEnter = (e: React.MouseEvent<HTMLAnchorElement>) => {
    onMouseEnter?.(e);
    if (!disabled && effectivePreload === "intent" && isSameOriginUrl(href)) {
      intentTimerRef.current = setTimeout(triggerPrefetch, effectiveDelay);
    }
  };

  const handleMouseLeave = (e: React.MouseEvent<HTMLAnchorElement>) => {
    onMouseLeave?.(e);
    if (intentTimerRef.current !== null) {
      clearTimeout(intentTimerRef.current);
      intentTimerRef.current = null;
    }
  };

  const handleFocus = (e: React.FocusEvent<HTMLAnchorElement>) => {
    onFocus?.(e);
    if (!disabled && effectivePreload === "intent" && isSameOriginUrl(href)) {
      triggerPrefetch();
    }
  };

  return (
    <a
      data-furin-link
      href={href}
      onClick={handleClick}
      onFocus={handleFocus}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      ref={anchorRef}
      {...(isActive ? { "data-status": "active" } : {})}
      {...anchorProps}
      {...extraProps}
      {...(disabled ? { "aria-disabled": true } : {})}
    >
      {resolvedChildren}
    </a>
  );
}

// ── SSR fallback router ────────────────────────────────────────────────────────

/**
 * Static fallback used by Link during SSR when there is no RouterProvider.
 * Must not reference `window` — this object is created at module parse time.
 */
/** @internal Exported for unit testing only. */
export const SSR_FALLBACK_ROUTER: RouterContextValue = {
  basePath: "",
  currentHref: "/",
  defaultPreload: "intent",
  defaultPreloadDelay: 50,
  defaultPreloadStaleTime: 30_000,
  invalidatePrefetch: (_path, _type) => {
    /* noop */
  },
  isNavigating: false,
  navigate: (_href, _opts) => Promise.resolve(),
  prefetch: (_href, _opts) => {
    /* noop */
  },
  refresh: (_opts) => Promise.resolve(),
  search: {},
  searchRoutes: [],
};

/**
 * Pure render helper — no hooks, safe to call from any context including SSR.
 * Computes href, active state, and applies activeProps / inactiveProps before
 * returning the final `<a>` element.
 */
function renderLinkElement<To extends RouteTo>(
  props: LinkBaseProps<To>,
  router: RouterContextValue
): React.ReactElement {
  const { activeHref, href } = resolveLinkHref(
    props,
    router,
    props.locale ?? localeOfHref(router.i18n, router.currentHref)
  );
  const isActive = activeHref !== undefined && router.currentHref === activeHref;
  const { resolvedChildren, extraProps } = resolveLinkState(props, isActive);

  // Destructure to strip Link-specific and client-only props before spreading onto <a>.
  const {
    to: _to,
    params: _params,
    search: _search,
    hash: _hash,
    locale: _locale,
    children: _children,
    activeProps: _ap,
    inactiveProps: _ip,
    disabled,
    preload: _p,
    preloadDelay: _pd,
    preloadStaleTime: _ps,
    replace: _r,
    resetScroll: _rs,
    shallow: _sh,
    onClick: _oc,
    onMouseEnter: _ome,
    onMouseLeave: _oml,
    onFocus: _of,
    // @ts-expect-error: defensive strip of accidental href prop passed via spread
    href: _href,
    ...anchorProps
  } = props;

  return createElement(
    "a",
    {
      "data-furin-link": true,
      href,
      ...(isActive ? { "data-status": "active" } : {}),
      ...anchorProps,
      ...extraProps,
      ...(disabled ? { "aria-disabled": true } : {}),
    },
    resolvedChildren
  );
}

/**
 * SSR-aware Link component.
 *
 * - **Server (SSR):** uses `RouterContext.Consumer` (a render-prop, not a hook)
 *   to read basePath / currentHref from any enclosing RouterProvider, then
 *   falls back to `SSR_FALLBACK_ROUTER` when no provider is present.
 *   `Context.Consumer` bypasses `ReactCurrentDispatcher` entirely, so it is
 *   safe even when two React instances coexist in the module graph (Bun HMR).
 * - **Client:** delegates to `LinkInteractive` which adds preloading, SPA
 *   navigation, active-state tracking and all other interactive features.
 */
export function Link<To extends RouteTo>(props: LinkProps<To>): React.ReactElement {
  if (typeof window === "undefined") {
    // Use Context.Consumer instead of useContext — the Consumer is processed
    // by react-dom/server directly (no dispatcher lookup), so it works even
    // when link.tsx is loaded under a second React instance via the
    // furin-dev-page virtual namespace after a Bun HMR reload.
    return createElement(RouterContext.Consumer, {
      // biome-ignore lint/correctness/noChildrenProp: render-prop pattern — RouterContext.Consumer requires children as a function; cannot be passed as createElement 3rd arg due to TypeScript overloads
      children: (routerCtx: RouterContextValue | null) =>
        renderLinkElement(props, routerCtx ?? SSR_FALLBACK_ROUTER),
    });
  }

  // ── Client rendering ──────────────────────────────────────────────────────
  return createElement(
    LinkInteractive as React.ComponentType<LinkBaseProps<RouteTo>>,
    props as LinkBaseProps<RouteTo>
  );
}
