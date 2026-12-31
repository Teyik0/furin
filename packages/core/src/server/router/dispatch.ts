import type { AnyElysia, Context } from "elysia";
import { toLogical } from "../../client/router/link-utils.ts";
import type {
  FurinNativeRouteContext,
  FurinPageGuard,
  FurinRouteDispatcher,
  FurinRouteKey,
  InvalidPageInput,
} from "../../define-route.ts";
import { LOCALE_PARAM } from "../../shared/i18n.ts";
import { stripNavigationDataSearch } from "../../shared/navigation-data.ts";
import { FurinNotFoundError } from "../../shared/not-found.ts";
import { isWithinPrefix, physicalPath } from "../../shared/prefix.ts";
import { ROUTE_MATCHES_KEY } from "../../shared/route-matches.ts";
import { getLogger } from "../context-logger.ts";
import {
  canonicalPagePath,
  type FurinI18nOptions,
  gateLocale,
  i18nOptions,
  type LocaleScope,
  runInLocaleScope,
  withSiteI18nTags,
} from "../i18n.ts";
import {
  adoptScopedRequest,
  allInstances,
  enterRequestScope,
  type FurinInstance,
  isNavigationDataRequest,
  markNavigationDataRequest,
  normalizePrefix,
  scopedInstance,
  withInstance,
} from "../instance.ts";
import type { LoaderResult } from "../render/loaders.ts";
import { renderRootNotFound, renderUnmatchedRoot, unmatchedRoute } from "../render/not-found.ts";
import { requestKeysBySegment } from "../render/request-loaders.ts";
import { renderSSR } from "../render/ssr.ts";
import { isUnknownStaticPath, listKnownPaths } from "../render/static-params.ts";
import { runInRequestSite, withSiteTags } from "../site.ts";
import { buildRouteMatcher } from "./patterns.ts";
import {
  renderFailedRouteData,
  renderResolvedRoute,
  renderRouteData,
  serializeNavigationRedirect,
} from "./plugin.ts";
import { mergeRouteSchemas } from "./schema-merge.ts";
import { type createSearchRouteMetadata, parseRouteParams, parseRouteQuery } from "./schemas.ts";
import type { ResolvedRoute, RootLayout } from "./types.ts";

/** A route and its root layout, with the modules current for one request. */
export interface CurrentRoute {
  root: RootLayout;
  route: ResolvedRoute;
}

/**
 * What a runtime plugs into the shared page pipeline. Development and
 * production dispatch, validate and render pages through the same code: they
 * differ only in where routes and modules come from and in what is cached.
 */
export interface PagePorts {
  /** Cache policy. */
  cache: {
    /**
     * The loader result of a live render, or `undefined` to let the renderer
     * run the loaders. A PPR route's result holds only its public loader
     * data, which the shell prerenders. A `data` request's loader failure is
     * a result, never a throw.
     */
    loaders: (
      current: CurrentRoute,
      ctx: Context,
      purpose: "data" | "document"
    ) => Promise<LoaderResult | undefined>;
    /**
     * Whether SSG, ISR and PPR documents, and their navigation data, are
     * served through the page cache. Otherwise every document renders live,
     * a PPR document prerendered and resumed on each request.
     */
    pages: boolean;
  };
  /** Module loader. */
  modules: {
    /** Serves navigation data with the route's current modules. */
    data: (
      route: ResolvedRoute,
      root: RootLayout,
      serve: (current: CurrentRoute) => Promise<Response>
    ) => Promise<Response>;
    /** Serves a document with the route's current modules. */
    document: (
      route: ResolvedRoute,
      root: RootLayout,
      serve: (current: CurrentRoute) => Promise<unknown>,
      context: Context
    ) => Promise<unknown>;
    /** The route to render once its loaders returned data. */
    render: (route: ResolvedRoute) => Promise<ResolvedRoute>;
  };
  /** Route source. */
  routes: {
    /** Whether a route of the table still has its page module. */
    has: (route: ResolvedRoute) => boolean;
    /** Whether Elysia validated and decoded native page route params. */
    validatesParams: boolean;
  };
}

/** Renders the pages of one route table (production, or one development snapshot). */
export interface RouteRenderer {
  /** Renders the page a native Elysia route handler was bound to. */
  native: FurinRouteDispatcher;
  /**
   * The runtime's single not-found path: renders a page Elysia has no route
   * for (a root catch-all page, a page added in development), else the root
   * not-found document.
   */
  notFound: (context: FurinNativeRouteContext) => Promise<unknown>;
  /** Logical paths of the table's static pages and of its `staticParams()` values. */
  paths: () => Promise<string[]>;
}

/** How a runtime answers page dispatch and SPA navigation requests. */
export interface RuntimeRoutes {
  /** Whether a logical path matches one of the runtime's pages. */
  matches: (path: string) => boolean;
  /** Development: reconciles the route topology before an HMR data refresh. */
  refresh: (() => Promise<void>) | undefined;
  renderer: () => RouteRenderer;
}

const runtimeRoutes = new WeakMap<FurinInstance, RuntimeRoutes>();
const pageGuards = new WeakMap<FurinInstance, FurinPageGuard>();

/** `furin({ beforeHandle })`: runs before each page render of the runtime. */
export function bindPageGuard(instance: FurinInstance, guard: FurinPageGuard): void {
  pageGuards.set(instance, guard);
}

export function bindRuntimeRoutes(instance: FurinInstance, routes: RuntimeRoutes): void {
  runtimeRoutes.set(instance, routes);
}

/** Whether a request targets a registered page in the specified Furin mount. */
export function isFurinPageRequest(request: Request, prefix: string): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return false;
  }
  const { pathname } = new URL(request.url);
  const mountPrefix = normalizePrefix(prefix);
  const containing = allInstances().filter((instance) => isWithinPrefix(pathname, instance.prefix));
  const longest = Math.max(-1, ...containing.map((instance) => instance.prefix.length));
  const owners = containing.filter((instance) => instance.prefix.length === longest);
  if (owners.length > 1) {
    throw new Error(
      `[furin] isFurinPageRequest() is ambiguous for ${JSON.stringify(pathname)}: ${owners.length} Furin runtimes declare that prefix. Call it while handling a request of the application that mounts them.`
    );
  }
  const [owner] = owners;
  const routes = owner?.prefix === mountPrefix ? runtimeRoutes.get(owner) : undefined;
  if (!routes) {
    return false;
  }
  const path = pathname.slice(mountPrefix.length) || "/";
  return !isFurinAssetPath(path) && routes.matches(path);
}

/** A page URL Furin knows without a request: see {@link knownPagePaths}. */
export interface KnownPagePath {
  /** The URL path, under the mount's prefix, as `<Link>` writes it. */
  readonly path: string;
  /** The `furin({ prefix })` of the mount serving it. */
  readonly prefix: string;
}

/**
 * `staticParams()` runs outside a request: its parent loaders get a synthetic
 * one, and public loaders never read the request.
 */
const KNOWN_PATHS_ORIGIN = "http://localhost";

/**
 * Every page URL of the Furin mounts composed with the current request (all
 * mounts outside one): each static page, plus the paths `staticParams()`
 * returns for dynamic ones. A dynamic page without `staticParams()` has no
 * known URL and is left out. Build a sitemap from it in an Elysia route.
 */
export async function knownPagePaths(): Promise<readonly KnownPagePath[]> {
  const mounts = await Promise.all(
    allInstances().map(async (instance) => {
      const routes = runtimeRoutes.get(instance);
      if (!routes) {
        return [];
      }
      const paths = await withInstance(instance, () => routes.renderer().paths());
      return paths.map((path) => ({
        path: physicalPath(instance.prefix, path),
        prefix: instance.prefix,
      }));
    })
  );
  return mounts.flat();
}

/** Paths Furin reserves for its assets and endpoints: never a page, even a catch-all. */
function isFurinAssetPath(path: string): boolean {
  return (
    path.startsWith("/_client/") ||
    path.startsWith("/_furin/") ||
    path.startsWith("/_bun_hmr_entry") ||
    path.startsWith("/public/") ||
    path === "/favicon.ico"
  );
}

/** A file extension in the last path segment: `/x.png`, `/wp-login.php`. */
const FILE_PATH_RE = /\.[^/.]+$/;

/**
 * Whether an unmatched request asks for a page: not a missing file, and an
 * `Accept` that admits HTML (or none).
 */
function requestsDocument(request: Request): boolean {
  const accept = request.headers.get("accept");
  return (
    !FILE_PATH_RE.test(new URL(request.url).pathname) &&
    (accept === null || accept.includes("text/html") || accept.includes("*/*"))
  );
}

/**
 * Removes the `?_furin=data` marker from a page request under `prefix`, or
 * returns `undefined` when the request is not a navigation data request.
 */
function stripNavigationDataRequest(request: Request, prefix: string): Request | undefined {
  if (request.method !== "GET") {
    return;
  }
  const url = new URL(request.url);
  const search = isWithinPrefix(url.pathname, prefix)
    ? stripNavigationDataSearch(url.search)
    : undefined;
  if (search === undefined) {
    return;
  }
  url.search = search;
  return new Request(url, request);
}

/**
 * Data requests are fetched with `redirect: "manual"`, so any redirect — from
 * a parent guard or a loader — reaches the client as a navigation payload.
 */
function serializeDataRedirect(response: Response, page: Request): Response | Promise<Response> {
  if (response.status < 300 || response.status >= 400) {
    return response;
  }
  return serializeNavigationRedirect(response, new URL(page.url), scopedInstance()?.prefix ?? "");
}

type RequestWrap = Parameters<AnyElysia["wrap"]>[0];

/**
 * The runtime's `.wrap()`: binds requests under its prefix to the runtime and
 * strips the navigation data marker before routing, so the page route itself
 * (with every parent guard) serves SPA navigation data.
 */
export function createRequestScope(instance: FurinInstance): RequestWrap {
  return (fetch) =>
    (request, ...rest) =>
      enterRequestScope(instance, request, () => {
        const page = stripNavigationDataRequest(request, instance.prefix);
        if (page) {
          adoptScopedRequest(page);
          markNavigationDataRequest();
        }
        const routes = runtimeRoutes.get(instance);
        // Development only: production routes have no refresh.
        const refresh =
          routes?.refresh &&
          page?.headers.get("x-furin-hmr-refresh") === "1" &&
          isRefreshablePage(routes, new URL(page.url).pathname, instance.prefix)
            ? routes.refresh
            : undefined;
        const dispatch = () =>
          page
            ? Promise.resolve(fetch(page, ...rest)).then((response) =>
                serializeDataRedirect(response, page)
              )
            : fetch(request, ...rest);
        return runInRequestSite(instance, request, () =>
          refresh ? refresh().then(dispatch) : dispatch()
        );
      });
}

function isRefreshablePage(routes: RuntimeRoutes, pathname: string, prefix: string): boolean {
  return isWithinPrefix(pathname, prefix) && routes.matches(pathname.slice(prefix.length) || "/");
}

/**
 * Invalid params mean the URL names no resource: the not-found boundary,
 * 404. An invalid query is the caller's error: the error boundary, 400.
 * No loader runs, so the failure belongs to the first segment that needs
 * loader data: the layouts above it stay rendered.
 */
function invalidInputResult(route: ResolvedRoute, input: InvalidPageInput): LoaderResult {
  const loaded = route.routeChain.findIndex((entry) => entry.loader || entry.requestLoader);
  const syncData = {
    [ROUTE_MATCHES_KEY]: Array.from(
      { length: loaded === -1 ? route.routeChain.length : loaded },
      () => ({ fields: {}, status: "success" })
    ),
  };
  return input === "params"
    ? { error: new FurinNotFoundError(undefined), headers: {}, syncData, type: "not-found" }
    : {
        error: new Error("Invalid query"),
        headers: {},
        message: "Invalid query",
        status: 400,
        syncData,
        type: "error",
      };
}

function listenerOrigin(context: FurinNativeRouteContext): string | undefined {
  return (context.server as { url?: { origin: string } } | undefined)?.url?.origin;
}

/**
 * Creates the renderer of one route table. `resolve` maps the key a native
 * handler was bound to onto its route — no URL is matched again.
 */
export function createRouteRenderer(
  instance: FurinInstance,
  routes: ResolvedRoute[],
  root: RootLayout,
  buildId: string,
  searchRoutes: ReturnType<typeof createSearchRouteMetadata>,
  resolve: (key: FurinRouteKey) => ResolvedRoute | undefined,
  ports: PagePorts
): RouteRenderer {
  const { prefix } = instance;
  const matchRoute = buildRouteMatcher(routes);
  // Every page's chain starts with the root: any page declares its request fields.
  const rootRequestKeys = routes
    .map((route) => requestKeysBySegment(route)?.[0])
    .find((keys) => keys !== undefined);

  /** Renders the failure of params or a query that did not validate. */
  const renderInvalidInput = (
    context: FurinNativeRouteContext,
    route: ResolvedRoute,
    input: InvalidPageInput
  ): Promise<unknown> => {
    const requestUrl = new URL(context.request.url);
    const logicalHref = toLogical(requestUrl.pathname, prefix) + requestUrl.search;
    context.params ??= {};
    context.query ??= {};
    const ctx = context as unknown as Context;
    const result = invalidInputResult(route, input);
    if (isNavigationDataRequest()) {
      return ports.modules.data(route, root, (current) =>
        renderFailedRouteData(current, ctx, result, logicalHref)
      );
    }
    return ports.modules.document(
      route,
      root,
      (current) => renderSSR(current.route, ctx, current.root, result, searchRoutes),
      ctx
    );
  };

  const guardInvalidInput = async (
    context: FurinNativeRouteContext,
    route: ResolvedRoute,
    input: InvalidPageInput
  ): Promise<unknown> => {
    const answer = await pageGuards.get(instance)?.(context as unknown as Context);
    return answer === undefined ? renderInvalidInput(context, route, input) : answer;
  };

  const renderPage = async (
    context: FurinNativeRouteContext,
    route: ResolvedRoute,
    params: { [key: string]: unknown },
    paramsValidated: boolean,
    locale: string | undefined
  ): Promise<unknown> => {
    // Every page render, native or through the not-found path (root
    // catch-alls, pages added in development), passes the guard first.
    const answer = await pageGuards.get(instance)?.(context as unknown as Context);
    if (answer !== undefined) {
      return answer;
    }
    const requestUrl = new URL(context.request.url);
    const logicalPath = toLogical(requestUrl.pathname, prefix);
    const parsedParams = paramsValidated
      ? { ok: true as const, params }
      : await parseRouteParams(params, mergeRouteSchemas(route.routeChain, "params"));
    if (!parsedParams.ok) {
      return renderInvalidInput(context, route, "params");
    }
    const parsedQuery = await parseRouteQuery(
      requestUrl,
      mergeRouteSchemas(route.routeChain, "query")
    );
    if (!parsedQuery.ok) {
      return renderInvalidInput(context, route, "query");
    }
    // Elysia drops the locale from params a schema validates: it is the URL's.
    context.params =
      locale === undefined
        ? parsedParams.params
        : { ...parsedParams.params, [LOCALE_PARAM]: locale };
    context.query = parsedQuery.query;
    const ctx = context as unknown as Context;
    const logicalHref = logicalPath + requestUrl.search;
    // `dynamicParams: false` is read from the current modules: development
    // re-imports the page per request.
    const isUnknown = (current: CurrentRoute) =>
      isUnknownStaticPath(current.route, ctx.params, requestUrl.origin);
    // Per-site locale and data tags are known once the request's site is.
    const sited = (current: CurrentRoute): CurrentRoute => ({
      ...current,
      route: withSiteTags(instance, withSiteI18nTags(instance, current.route)),
    });
    if (isNavigationDataRequest()) {
      getLogger().set({ path: logicalHref, routePattern: route.pattern });
      return ports.modules.data(route, root, async (current) =>
        (await isUnknown(current))
          ? renderFailedRouteData(
              current,
              ctx,
              invalidInputResult(current.route, "params"),
              logicalHref
            )
          : renderRouteData(sited(current), ctx, searchRoutes, logicalHref, ports)
      );
    }
    return ports.modules.document(
      route,
      root,
      async (current) =>
        (await isUnknown(current))
          ? renderSSR(
              current.route,
              ctx,
              current.root,
              invalidInputResult(current.route, "params"),
              searchRoutes
            )
          : renderResolvedRoute(sited(current), ctx, buildId, searchRoutes, ports),
      ctx
    );
  };

  const renderMissingPage = (context: FurinNativeRouteContext): Promise<unknown> => {
    // The router loads a URL without a page as a document, which renders the
    // root not-found page: rendering it for the data request would be wasted.
    if (isNavigationDataRequest()) {
      return Promise.resolve(
        new Response(null, { headers: { "cache-control": "private, no-store" }, status: 404 })
      );
    }
    return renderRootNotFound(root, context.request, listenerOrigin(context));
  };

  /**
   * A page URL no page matched: under a root with loaders, a document request
   * the page guard lets through renders inside the root layout, with the
   * root's loaders (`locale`: the served locale of an i18n mount).
   */
  const renderUnmatchedPage = async (
    context: FurinNativeRouteContext,
    locale: string | undefined
  ): Promise<unknown> => {
    if (
      !(root.route.loader || root.route.requestLoader) ||
      isNavigationDataRequest() ||
      !requestsDocument(context.request)
    ) {
      return renderMissingPage(context);
    }
    if ((await pageGuards.get(instance)?.(context as unknown as Context)) !== undefined) {
      return renderMissingPage(context);
    }
    context.params = locale === undefined ? {} : { [LOCALE_PARAM]: locale };
    return renderUnmatchedRoot(
      withSiteTags(instance, withSiteI18nTags(instance, unmatchedRoute(root, rootRequestKeys))),
      root,
      context,
      physicalPath(prefix, locale === undefined ? "/" : `/${locale}`),
      searchRoutes,
      listenerOrigin(context)
    );
  };

  /**
   * An i18n mount serves its pages under a live locale only: a path whose
   * first segment is no locale redirects under the visitor's, an offline
   * locale's path renders the root not-found page.
   */
  const withLocale = async (
    context: FurinNativeRouteContext,
    options: FurinI18nOptions,
    serve: (scope: LocaleScope) => Promise<unknown>
  ): Promise<unknown> => {
    const { request } = context;
    const gate = await gateLocale(
      instance,
      options,
      request,
      toLogical(new URL(request.url).pathname, prefix)
    );
    if (gate.kind === "redirect") {
      return gate.response;
    }
    if (gate.kind === "locale") {
      return runInLocaleScope(gate.scope, () => serve(gate.scope));
    }
    // The locale can go live again: no cache keeps its 404.
    const missing = await runInLocaleScope(gate.scope, () => renderMissingPage(context));
    if (missing instanceof Response) {
      missing.headers.set("cache-control", "private, no-store");
    }
    return missing;
  };

  const render = (
    context: FurinNativeRouteContext,
    route: ResolvedRoute,
    params: { [key: string]: unknown },
    paramsValidated: boolean
  ): Promise<unknown> => {
    const options = i18nOptions(instance);
    return options === undefined
      ? renderPage(context, route, params, paramsValidated, undefined)
      : withLocale(context, options, (scope) =>
          renderPage(context, route, params, paramsValidated, scope.locale)
        );
  };

  const notFound = (context: FurinNativeRouteContext): Promise<unknown> => {
    const { request } = context;
    const path = toLogical(new URL(request.url).pathname, prefix);
    const isPagePath =
      (request.method === "GET" || request.method === "HEAD") && !isFurinAssetPath(path);
    const matched = isPagePath ? matchRoute(path) : null;
    const options = i18nOptions(instance);
    if (matched && ports.routes.has(matched.route)) {
      // Elysia routes no such spelling: rendering here would skip every guard of the
      // application. Its canonical URL goes through them.
      const canonical = canonicalPagePath(options, path);
      if (canonical !== path) {
        const { search } = new URL(request.url);
        return Promise.resolve(
          new Response(null, {
            headers: { location: physicalPath(prefix, canonical) + search },
            status: 308,
          })
        );
      }
      return render(context, matched.route, matched.params, false);
    }
    if (isPagePath && options !== undefined) {
      return withLocale(context, options, (scope) => renderUnmatchedPage(context, scope.locale));
    }
    return isPagePath ? renderUnmatchedPage(context, undefined) : renderMissingPage(context);
  };

  return {
    native: (context, routeKey, invalidInput) => {
      const route = resolve(routeKey);
      // Development: the mounted Elysia route can outlive its source file.
      if (!(route && ports.routes.has(route))) {
        return notFound(context);
      }
      if (invalidInput !== undefined) {
        // Production validated the input natively: the guard has not run yet.
        const options = i18nOptions(instance);
        return options === undefined
          ? guardInvalidInput(context, route, invalidInput)
          : withLocale(context, options, () => guardInvalidInput(context, route, invalidInput));
      }
      // Production's native route has already validated and decoded params;
      // the development shell is schema-free so it follows edited schemas.
      // Elysia leaves params undefined on static routes.
      const nativeParams = (context.params ?? {}) as { [key: string]: unknown };
      return render(context, route, nativeParams, ports.routes.validatesParams);
    },
    notFound,
    paths: async () =>
      (await listKnownPaths(routes, routes, KNOWN_PATHS_ORIGIN)).map(({ path }) => path),
  };
}

function ownerRenderer(fallback: FurinInstance | undefined): RouteRenderer {
  const instance = scopedInstance() ?? fallback;
  const routes = instance && runtimeRoutes.get(instance);
  if (!routes) {
    const declared = allInstances().map((peer) => JSON.stringify(peer.prefix || "/"));
    throw new Error(
      `[furin] A Furin page route was reached outside every declared prefix (${declared.join(", ")}). furin({ prefix }) must be the full physical path: mount Furin on an Elysia instance without a prefix and repeat the parent prefix in furin({ prefix }).`
    );
  }
  return routes.renderer();
}

/**
 * Dispatches a native Furin route to the runtime owning the request. Native
 * route handlers share one Elysia decorator across mounts, so the runtime
 * comes from the request scope its wrap opened.
 */
export function dispatchNativeRoute(
  context: FurinNativeRouteContext,
  route: FurinRouteKey,
  invalidInput: InvalidPageInput | undefined
): unknown {
  return ownerRenderer(undefined).native(context, route, invalidInput);
}

/**
 * Answers a request no page route handled, for the runtime owning it (or
 * `instance`, whose hook caught it, when no runtime owns the path).
 */
export function renderNotFound(
  instance: FurinInstance,
  context: FurinNativeRouteContext
): Promise<unknown> {
  return ownerRenderer(instance).notFound(context);
}
