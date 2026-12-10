// biome-ignore-all lint/performance/noAwaitInLoops: prerendering runs routes sequentially for deterministic output
import type { SsgCacheEntry } from "./cache/index.ts";
import { i18nOptions, liveLocales } from "./i18n.ts";
import { allInstances, type FurinInstance, withInstance } from "./instance.ts";
import { hasRequestLoader } from "./render/request-loaders.ts";
import { prerenderSSG } from "./render/ssg.ts";
import {
  type BuildStaticParams,
  hasStaticParams,
  type KnownPath,
  listKnownPaths,
  renderStaticPaths,
  resolveBuildStaticParams,
} from "./render/static-params.ts";
import { buildRouteMatcher, resolveDocumentMode } from "./router/patterns.ts";
import { createSearchRouteMetadata } from "./router/schemas.ts";
import type { ResolvedRoute, RootLayout } from "./router/types.ts";
import { hasSite } from "./site.ts";

// Build-time prerendering runs inside the production bundle, so pages render
// with exactly the code, plugins and configuration that will serve them.

const PRERENDER_ORIGIN = "http://localhost";

export interface SsgSnapshot {
  [path: string]: SsgCacheEntry;
}

/** What one mounted app knows and renders at build time. */
export interface AppPrerender {
  paths: KnownPath[];
  prefix: string;
  /** SSG documents Furin serves from memory; absent when the platform caches pages. */
  ssg: SsgSnapshot | undefined;
  /** `staticParams()` values the production server reads instead of calling it. */
  staticParams: BuildStaticParams;
  /** Why this mount prerendered nothing, for the build log. */
  warning?: string;
}

interface PrerenderSource {
  root: RootLayout;
  routes: ResolvedRoute[];
}

const sources = new WeakMap<FurinInstance, PrerenderSource>();

/** Makes a production runtime's routes available to the build's prerender pass. */
export function registerPrerenderSource(instance: FurinInstance, source: PrerenderSource): void {
  sources.set(instance, source);
}

function hasRequestDependentInput(route: ResolvedRoute, root: RootLayout): boolean {
  return [root.route, ...route.routeChain].some((routeConfig) => routeConfig.query !== undefined);
}

/**
 * Every SSG/ISR URL known at build time: fixed routes plus the values returned
 * by staticParams(). Routes with a query schema stay on-demand.
 */
function listPrerenderPaths(
  routes: ResolvedRoute[],
  root: RootLayout,
  origin: string
): Promise<KnownPath[]> {
  const targets = routes.filter(
    (route) => resolveDocumentMode(route) !== "ssr" && !hasRequestDependentInput(route, root)
  );
  return listKnownPaths(targets, routes, origin);
}

/** Renders the staticParams() documents of SSG routes without request loaders. */
export async function renderSsgSnapshot(
  routes: ResolvedRoute[],
  root: RootLayout,
  origin: string
): Promise<SsgSnapshot> {
  const searchRoutes = createSearchRouteMetadata(routes);
  const targets = routes.filter(
    (route) =>
      resolveDocumentMode(route) === "ssg" && hasStaticParams(route) && !hasRequestLoader(route)
  );
  const { paramsFailures, rendered } = await renderStaticPaths(
    targets,
    buildRouteMatcher(routes),
    origin,
    async (route, { params, path }) =>
      [path, await prerenderSSG(route, params, root, origin, undefined, searchRoutes)] as const
  );
  if (paramsFailures[0] !== undefined) {
    throw paramsFailures[0].error;
  }
  const snapshot: SsgSnapshot = {};
  for (const [path, result] of rendered) {
    if (!(result instanceof Response)) {
      snapshot[path] = result;
    }
  }
  return snapshot;
}

/**
 * Why a `furin({ i18n })` mount prerenders nothing: a build without its locale
 * source (no API in CI) leaves its pages to render on demand, as a failing
 * loader does, and requests call `resolve()` again.
 */
async function unresolvedLocales(instance: FurinInstance): Promise<string | undefined> {
  const options = i18nOptions(instance);
  if (options === undefined) {
    return;
  }
  try {
    await liveLocales(instance, options);
  } catch (error) {
    const mount = instance.prefix === "" ? "the root app" : `the app at "${instance.prefix}"`;
    return `[furin] i18n.resolve() failed at build time (${error instanceof Error ? error.message : String(error)}): nothing is prerendered for ${mount}, whose pages render on demand.`;
  }
}

/**
 * Collects the build-time prerender output of every production runtime in
 * this process. `render` is false when the platform caches public pages.
 */
export async function collectPrerenders(render: boolean): Promise<AppPrerender[]> {
  const prerenders: AppPrerender[] = [];
  for (const instance of allInstances()) {
    const source = sources.get(instance);
    if (source === undefined) {
      continue;
    }
    const { root, routes } = source;
    const { prefix } = instance;
    prerenders.push(
      await withInstance(instance, async () => {
        // A site mount renders on demand: its pages need the site of a request.
        if (hasSite(instance)) {
          return { paths: [], prefix, ssg: render ? {} : undefined, staticParams: {} };
        }
        const warning = await unresolvedLocales(instance);
        return warning === undefined
          ? {
              paths: await listPrerenderPaths(routes, root, PRERENDER_ORIGIN),
              prefix,
              ssg: render ? await renderSsgSnapshot(routes, root, PRERENDER_ORIGIN) : undefined,
              staticParams: await resolveBuildStaticParams(routes, PRERENDER_ORIGIN),
            }
          : { paths: [], prefix, ssg: render ? {} : undefined, staticParams: {}, warning };
      })
    );
  }
  return prerenders;
}
