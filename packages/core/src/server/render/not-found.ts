import type { Context } from "elysia";
import { createElement } from "react";
import { type DocumentAssets, FurinDocumentFallback } from "../../client/document.tsx";
import { QueryStore } from "../../client/query-store.ts";
import { resolveRouteElement } from "../../client/route-element.tsx";
import { normalizeHref, toLogical } from "../../client/router/link-utils.ts";
import type { RouterContextValue } from "../../client/router/types.ts";
import type { FurinNativeRouteContext } from "../../define-route.ts";
import type { FurinSchema } from "../../shared/elysia-contract.ts";
import { FurinNotFoundError } from "../../shared/not-found.ts";
import {
  ROUTE_MATCHES_KEY,
  type SerializedRouteMatch,
  serializedRouteMatches,
} from "../../shared/route-matches.ts";
import type { SearchParamsInput, SearchRouteMetadata } from "../../shared/search-params.ts";
import { getLogger } from "../context-logger.ts";
import { i18nOptions } from "../i18n.ts";
import { currentInstance, isDevelopment } from "../instance.ts";
import { parseRouteQuery } from "../router/schemas.ts";
import type { ResolvedRoute, RootLayout } from "../router/types.ts";
import { useRequestCspNonce } from "../security/csp.ts";
import { withLoaderQueries } from "../sync/query-context.ts";
import { streamToString } from "./assemble.ts";
import { withDocumentState } from "./document.tsx";
import { buildNotFoundElement, SERVER_RESET_NOOP } from "./element.tsx";
import { runMixedLoaders } from "./loaders.ts";
import { withSSRRouterContext } from "./prepare-render.ts";
import { renderToReadableStream } from "./react-stream.ts";
import { resolveRouteHead, warnHeadFailure } from "./route-head.ts";
import { generateIndexHtml } from "./shell.ts";
import { renderSSR } from "./ssr.ts";
import {
  documentAssetsFromTemplate,
  getDevDocumentAssets,
  getProductionDocumentAssets,
} from "./template.ts";

/** The query of an unmatched URL: the root's schema decodes it, else it stays raw. */
async function unmatchedQuery(root: RootLayout, url: URL): Promise<SearchParamsInput> {
  const parsedQuery = await parseRouteQuery(url, root.route.query as FurinSchema | undefined);
  if (parsedQuery.ok) {
    return parsedQuery.query;
  }
  const rawQuery = await parseRouteQuery(url, undefined);
  return rawQuery.ok ? rawQuery.query : {};
}

/**
 * The route of an unmatched URL under a root with loaders: the root alone,
 * whose not-found fails the page segment below it. `requestKeys` are the
 * root's request fields, as every page of the table declares them.
 */
export function unmatchedRoute(root: RootLayout, requestKeys: string[] | undefined): ResolvedRoute {
  return {
    layouts: [],
    // The root's own mode decides: an ISR or SSG root goes through the segment cache.
    mode: "ssr",
    page: { __type: "FURIN_PAGE", _route: root.route, component: () => null },
    // No page has the root file's path: its cache keys stay apart from theirs.
    path: root.path,
    pattern: "/*",
    requestKeys,
    requestKeysByLoader: requestKeys === undefined ? undefined : [requestKeys],
    routeChain: [root.route],
    segmentBoundaries: [{ depth: 0, error: root.error, notFound: root.notFound, path: root.path }],
    tags: root.route.tags,
  };
}

/**
 * Renders an unmatched URL inside the root layout: the root's loaders run,
 * then its not-found renders below it, with the root head. The loaders see
 * `loaderPath`, the mount's root, never the URL: an ISR or SSG root keeps one
 * segment cache entry for every unmatched URL. A loader that fails or calls
 * `notFound()`, and a render that is not a 404, keep the minimal document
 * of {@link renderRootNotFound}; a loader's redirect is answered.
 */
export async function renderUnmatchedRoot(
  route: ResolvedRoute,
  root: RootLayout,
  context: FurinNativeRouteContext,
  loaderPath: string,
  searchRoutes: SearchRouteMetadata[],
  listenerOrigin: string | undefined
): Promise<Response> {
  const fallback = () => renderRootNotFound(root, context.request, listenerOrigin);
  // A query the root rejects never reaches its loader, as on a matched page:
  // its raw params would otherwise key one cache entry each.
  const url = new URL(context.request.url);
  const parsedQuery = await parseRouteQuery(url, root.route.query as FurinSchema | undefined);
  if (!parsedQuery.ok) {
    return fallback();
  }
  context.query = parsedQuery.query;
  const ctx = context as unknown as Context;
  const loaderCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    path: loaderPath,
  }) as Context;
  const result = await runMixedLoaders(route, loaderCtx);
  if (result.type === "redirect") {
    return result.response;
  }
  if (result.type !== "data") {
    return fallback();
  }
  getLogger().set({ furin: { action: "catch_all", path: url.pathname, render: "not-found" } });
  let response: Response;
  try {
    response = await renderSSR(
      route,
      ctx,
      root,
      // The loaders' query store renders the layout's `useQuery` reads.
      withLoaderQueries(
        {
          deferredPromises: result.deferredPromises,
          error: new FurinNotFoundError(undefined),
          headers: result.headers,
          syncData: {
            ...result.syncData,
            path: normalizeHref(toLogical(url.pathname, currentInstance().prefix)),
            // The root's match only: the not-found fails the segment below it.
            [ROUTE_MATCHES_KEY]: serializedRouteMatches(result.syncData).slice(0, 1),
          },
          type: "not-found",
        },
        result
      ),
      searchRoutes
    );
  } catch (renderError) {
    // Development rethrows a failed shell, such as a layout reading a request
    // field that rejected; production answers it with a 500.
    getLogger().set({
      furin: {
        action: "component_render_failed",
        error: renderError instanceof Error ? renderError.message : String(renderError),
        render: "not-found",
      },
    });
    return fallback();
  }
  if (response.status === 404) {
    return response;
  }
  await response.body?.cancel();
  return fallback();
}

/**
 * Renders the root-level not-found component into a complete 404 HTML Response.
 * Used by the Elysia `.error` catch-all when no route matches the request URL.
 */
export async function renderRootNotFound(
  root: RootLayout,
  request: Request | undefined,
  listenerOrigin?: string
): Promise<Response> {
  const productionAssets = getProductionDocumentAssets();
  let assets: DocumentAssets;
  if (isDevelopment() && listenerOrigin) {
    try {
      assets = await getDevDocumentAssets(listenerOrigin);
    } catch {
      assets = documentAssetsFromTemplate(generateIndexHtml());
    }
  } else if (productionAssets === null) {
    assets = documentAssetsFromTemplate(generateIndexHtml());
  } else {
    assets = productionAssets;
  }
  const notFoundError = new FurinNotFoundError(undefined);
  const nonce = request ? useRequestCspNonce(request) : undefined;

  // The request-scope wrap binds the path-resolved instance before this
  // handler runs, so its prefix is the basePath — SSR'd links on the 404
  // page must be physical (prefixed), and currentHref logical, exactly like
  // the regular render pipeline.
  const basePath = currentInstance().prefix;
  const requestUrl = request ? new URL(request.url) : undefined;
  const logicalPath = requestUrl ? normalizeHref(toLogical(requestUrl.pathname, basePath)) : "/";
  const query = requestUrl ? await unmatchedQuery(root, requestUrl) : {};
  const notFoundContext: RouterContextValue = {
    basePath,
    currentHref: logicalPath,
    defaultPreload: "intent",
    defaultPreloadDelay: 50,
    defaultPreloadStaleTime: 30_000,
    i18n: i18nOptions(currentInstance()) !== undefined,
    invalidatePrefetch: (_path, _type) => {
      /* noop */
    },
    isNavigating: false,
    navigate: (_href, _opts) => Promise.resolve(),
    prefetch: (_href, _opts) => {
      /* noop */
    },
    refresh: (_opts) => Promise.resolve(),
    search: query,
    searchRoutes: [],
  };

  getLogger().set({
    furin: {
      action: "catch_all",
      path: requestUrl?.pathname ?? "/",
      render: "not-found",
    },
  });

  // No page matched, so no loader ran. A root layout that needs loader data
  // cannot render: the not-found then belongs to the root segment and renders
  // inside the minimal document.
  const failure: SerializedRouteMatch = {
    error: { message: notFoundError.message },
    status: "notFound",
  };
  const rootLoaded = !(root.route.loader || root.route.requestLoader);
  const data = {
    params: {},
    path: logicalPath,
    query,
    [ROUTE_MATCHES_KEY]: rootLoaded ? [{ fields: {}, status: "success" }, failure] : [failure],
  };
  // A root head that throws leaves the 404 without route head rather than failing it.
  const routeHead = resolveRouteHead([root.route], undefined, data, rootLoaded ? 1 : 0, undefined);
  if (routeHead.failure !== undefined) {
    warnHeadFailure(routeHead.failure);
  }
  const { head } = routeHead;
  let reactStream: Awaited<ReturnType<typeof renderToReadableStream>>;
  try {
    reactStream = await renderToReadableStream(
      withDocumentState(
        withSSRRouterContext(
          resolveRouteElement({
            boundaries: [{ depth: 0, error: root.error, notFound: root.notFound }],
            boundaryOptions: undefined,
            chain: [root.route],
            data,
            i18n: i18nOptions(currentInstance()) !== undefined,
            page: undefined,
            reset: SERVER_RESET_NOOP,
            rootBoundary: root,
          }),
          notFoundContext
        ),
        assets,
        head,
        data,
        new QueryStore(undefined, undefined),
        nonce
      ),
      { nonce }
    );
  } catch (renderError) {
    // The user's not-found component itself threw. Fall back to the built-in
    // screen, but surface the failure — silently swallowing it hides a broken
    // 404 page from logs and drains.
    getLogger().set({
      furin: {
        action: "component_render_failed",
        error: renderError instanceof Error ? renderError.message : String(renderError),
        render: "not-found",
      },
    });
    reactStream = await renderToReadableStream(
      withDocumentState(
        createElement(
          FurinDocumentFallback,
          null,
          withSSRRouterContext(buildNotFoundElement(undefined, notFoundError), notFoundContext)
        ),
        assets,
        head,
        data,
        new QueryStore(undefined, undefined),
        nonce
      ),
      { nonce }
    );
  }
  await reactStream.allReady;
  const html = await streamToString(reactStream);

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
    status: 404,
  });
}
