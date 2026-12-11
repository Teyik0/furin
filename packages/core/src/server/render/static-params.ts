import type { Context } from "elysia";
import type {
  RuntimeData,
  RuntimePage,
  RuntimeParams,
  RuntimeRoute,
  RuntimeStaticParams,
} from "../../client/internal/runtime-types.ts";
import { LOCALE_PARAM, localizePattern } from "../../shared/i18n.ts";
import { mapWithConcurrency } from "../../shared/utils/index.ts";
import {
  localeOfParams,
  localeParamBranches,
  pagePattern,
  runInParamsLocaleScope,
} from "../i18n.ts";
import { isDevelopment } from "../instance.ts";
import { buildRouteMatcher, canonicalPathParam } from "../router/patterns.ts";
import type { ResolvedRoute } from "../router/types.ts";
import { siteCacheKey } from "../site.ts";
import { resolvePath } from "./assemble.ts";
import { runPublicLoaders } from "./loaders.ts";

interface StaticParamsStage {
  ancestors: RuntimeRoute[];
  run: RuntimeStaticParams;
}

const STATIC_PARAMS_CONCURRENCY = 4;
const DYNAMIC_SEGMENT_RE = /\/:[^/]+|\/\*/;

export interface StaticPath {
  params: RuntimeParams;
  path: string;
}

function collectStaticParamsStages(route: ResolvedRoute): StaticParamsStage[] {
  const stages: StaticParamsStage[] = [];
  for (const [index, entry] of route.routeChain.entries()) {
    if (entry.staticParams) {
      stages.push({ ancestors: route.routeChain.slice(0, index), run: entry.staticParams });
    }
  }
  if (route.page.staticParams) {
    stages.push({ ancestors: route.routeChain, run: route.page.staticParams });
  }
  return stages;
}

function ancestorPattern(route: ResolvedRoute, ancestors: RuntimeRoute[]): string {
  const ancestorSourcePath = ancestors.at(-1)?.sourcePath;
  if (ancestors.length <= 1) {
    // An i18n root serves `/:locale`.
    return route.pattern === pagePattern(route.pattern) ? "/" : localizePattern("/");
  }
  return route.layouts.find(({ path }) => path === ancestorSourcePath)?.pattern ?? route.pattern;
}

function createBuildContext(pattern: string, params: RuntimeParams, origin: string): Context {
  const path = resolvePath(pattern, params);
  return {
    cookie: {},
    headers: {},
    params,
    path,
    query: {},
    redirect: (url: string, status: number | undefined) =>
      new Response(null, { headers: { Location: url }, status: status ?? 302 }),
    request: new Request(new URL(path, origin)),
    set: { headers: {} },
  } as Context;
}

async function runAncestorLoaders(
  route: ResolvedRoute,
  ancestors: RuntimeRoute[],
  params: RuntimeParams,
  origin: string
): Promise<RuntimeData> {
  const pattern = ancestorPattern(route, ancestors);
  const result = await runPublicLoaders(
    {
      ...route,
      page: { ...route.page, loader: undefined },
      pattern,
      routeChain: ancestors.filter((entry) => entry.mode !== "ssr"),
    },
    createBuildContext(pattern, params, origin)
  );

  if (result.type === "redirect") {
    throw result.response;
  }
  if (result.type === "not-found") {
    throw result.error;
  }
  if (result.type === "error") {
    throw result.error;
  }

  const data: RuntimeData = {};
  for (const [key, value] of Object.entries(result.syncData)) {
    if (key !== "params" && key !== "path" && key !== "query") {
      data[key] = value;
    }
  }
  Object.assign(data, result.deferredPromises);
  return data;
}

function createStaticParamsContext(
  route: ResolvedRoute,
  ancestors: RuntimeRoute[],
  params: RuntimeParams,
  origin: string
): RuntimeData & { params: RuntimeParams } {
  const target: RuntimeData & { params: RuntimeParams } = { params };
  const fields = new Map<string, Promise<unknown>>();
  let parentData: Promise<RuntimeData> | undefined;

  return new Proxy(target, {
    get(context, property: string | symbol) {
      if (typeof property !== "string" || Object.hasOwn(context, property)) {
        return Reflect.get(context, property);
      }
      if (
        property === "then" ||
        property === "catch" ||
        property === "finally" ||
        property === "toJSON"
      ) {
        return;
      }
      let field = fields.get(property);
      if (!field) {
        parentData ??= runAncestorLoaders(route, ancestors, params, origin);
        field = parentData.then((data) => data[property]);
        fields.set(property, field);
      }
      return field;
    },
  });
}

export function hasStaticParams(route: ResolvedRoute): boolean {
  return (
    route.page.staticParams !== undefined ||
    route.routeChain.some((entry) => entry.staticParams !== undefined)
  );
}

export async function resolveStaticParams(
  route: ResolvedRoute,
  origin: string
): Promise<RuntimeParams[] | undefined> {
  const stages = collectStaticParamsStages(route);
  if (stages.length === 0) {
    return;
  }

  // Each locale of an i18n mount is a branch: staticParams() read it from params.
  let branches: RuntimeParams[] = await localeParamBranches();
  for (const stage of stages) {
    // Stages are dependent (parent params feed the next stage), while sibling
    // branches are independent and can run through a bounded worker pool.
    // biome-ignore lint/performance/noAwaitInLoops: each stage consumes the previous stage's params
    const branchValues = await mapWithConcurrency(
      branches,
      STATIC_PARAMS_CONCURRENCY,
      async (params) => {
        // getLocale() reads the branch's locale, in staticParams() and its ancestor loaders.
        const values = await runInParamsLocaleScope(params, route.pattern, async () =>
          stage.run(createStaticParamsContext(route, stage.ancestors, params, origin))
        );
        if (!Array.isArray(values)) {
          throw new TypeError(
            `[furin] staticParams() for "${route.pattern}" must return an array.`
          );
        }
        return values.map((value) => ({ ...params, ...value }));
      }
    );
    branches = branchValues.flat();
  }
  return branches;
}

/** Under `furin({ site })`, each site resolves its own list: its parents' data is its own. */
const staticParamsByPage = new WeakMap<
  RuntimePage,
  Map<string, Promise<RuntimeParams[] | undefined>>
>();
/** Sites whose list one page keeps; each `Host` can make a site. */
const MAX_SITES_PER_PAGE = 1000;
const knownPathSets = new WeakMap<RuntimeParams[], Set<string>>();

/** `staticParams()` values by route pattern, as one build resolved them. */
export interface BuildStaticParams {
  readonly [pattern: string]: RuntimeParams[];
}

/**
 * A route's `staticParams()` values. Production reads the list its build
 * resolved, as Next.js calls `generateStaticParams` once per build, so the
 * warm-up, `dynamicParams` and `knownPagePaths()` never call it again. Without
 * a build list it calls it once per page and process. Development calls it on
 * every read, as `next dev` does. A failed call is not kept.
 */
function cachedStaticParams(
  route: ResolvedRoute,
  origin: string
): Promise<RuntimeParams[] | undefined> {
  if (isDevelopment()) {
    return resolveStaticParams(route, origin);
  }
  const { page } = route;
  let bySite = staticParamsByPage.get(page);
  if (bySite === undefined) {
    bySite = new Map();
    staticParamsByPage.set(page, bySite);
  }
  const site = siteCacheKey("");
  let params = bySite.get(site);
  if (params === undefined) {
    if (bySite.size >= MAX_SITES_PER_PAGE) {
      bySite.delete(bySite.keys().next().value as string);
    }
    params = resolveStaticParams(route, origin);
    bySite.set(site, params);
    const sites = bySite;
    const pending = params;
    // An evicted call must not delete the list that replaced it.
    pending.catch(() => sites.get(site) === pending && sites.delete(site));
  }
  return params;
}

/** Production: serves `routes` from the `staticParams()` values their build resolved. */
export function adoptBuildStaticParams(routes: ResolvedRoute[], build: BuildStaticParams): void {
  for (const route of routes) {
    const params = build[route.pattern];
    if (params !== undefined) {
      staticParamsByPage.set(route.page, new Map([["", Promise.resolve(params)]]));
    }
  }
}

/** Resolves, once per page, the `staticParams()` values a build ships to its server. */
export async function resolveBuildStaticParams(
  routes: ResolvedRoute[],
  origin: string
): Promise<BuildStaticParams> {
  const targets = routes.filter(hasStaticParams);
  const values = await mapWithConcurrency(targets, STATIC_PARAMS_CONCURRENCY, (route) =>
    cachedStaticParams(route, origin)
  );
  return Object.fromEntries(
    targets.map((route, index) => [route.pattern, values[index] as RuntimeParams[]])
  );
}

/**
 * Whether `config({ dynamicParams: false })` rejects these params because
 * the page's `staticParams()` does not return them.
 */
export async function isUnknownStaticPath(
  route: ResolvedRoute,
  params: RuntimeParams,
  origin: string
): Promise<boolean> {
  if (route.page.dynamicParams !== false) {
    return false;
  }
  const known = (await cachedStaticParams(route, origin)) ?? [];
  let paths = knownPathSets.get(known);
  if (paths === undefined) {
    paths = new Set(
      known.map((entry) =>
        knownPathKey(
          route.pattern,
          Object.fromEntries(
            Object.entries(entry).map(([name, value]) => [name, canonicalPathParam(name, value)])
          )
        )
      )
    );
    knownPathSets.set(known, paths);
  }
  return !paths.has(knownPathKey(route.pattern, params));
}

/**
 * `dynamicParams: false` limits the page params, never the locale: a locale
 * that went live after the build serves the build's paths too.
 */
function knownPathKey(pattern: string, params: RuntimeParams): string {
  return resolvePath(
    pattern,
    localeOfParams(params) === undefined ? params : { ...params, [LOCALE_PARAM]: LOCALE_PARAM }
  );
}

/**
 * Concrete URLs a route renders at build time: its own path when the pattern
 * has no dynamic segment, otherwise one path per `staticParams()` entry.
 * Paths that `matchRoute` resolves to another route (e.g. `/about` returned by
 * `/:slug` while a static `/about` page exists) are dropped so the owning
 * route's output is never overwritten. Resolves to `undefined` for a dynamic
 * route without `staticParams()`.
 */
export async function expandStaticPaths(
  route: ResolvedRoute,
  matchRoute: (pathname: string) => { route: ResolvedRoute } | null,
  origin: string
): Promise<StaticPath[] | undefined> {
  let paramSets: RuntimeParams[];
  if (!DYNAMIC_SEGMENT_RE.test(pagePattern(route.pattern))) {
    paramSets = await localeParamBranches();
  } else if (hasStaticParams(route)) {
    paramSets = (await cachedStaticParams(route, origin)) ?? [];
  } else {
    return;
  }
  return paramSets
    .map((params) => ({ params, path: resolvePath(route.pattern, params) }))
    .filter(({ path }) => matchRoute(path)?.route === route);
}

/** A concrete URL of a route, from its pattern or its `staticParams()`. */
export interface KnownPath {
  path: string;
  pattern: string;
}

/**
 * The concrete paths of `targets`: static patterns, plus the `staticParams()`
 * paths of dynamic ones. `routes` is the whole table, so a path another route
 * owns is left to it.
 */
export async function listKnownPaths(
  targets: ResolvedRoute[],
  routes: ResolvedRoute[],
  origin: string
): Promise<KnownPath[]> {
  const matchRoute = buildRouteMatcher(routes);
  const expanded = await mapWithConcurrency(targets, STATIC_PARAMS_CONCURRENCY, async (route) =>
    ((await expandStaticPaths(route, matchRoute, origin)) ?? []).map(({ path }) => ({
      path,
      pattern: route.pattern,
    }))
  );
  return expanded.flat();
}

/** Maximum concurrent staticParams() and render calls of a static render pass. */
const STATIC_RENDER_CONCURRENCY = 4;

export interface StaticRenderPass<T> {
  /** Dynamic routes without staticParams(). */
  missingParams: ResolvedRoute[];
  /** Routes whose staticParams() threw. */
  paramsFailures: { error: unknown; route: ResolvedRoute }[];
  /** One result per rendered path, in route then path order. */
  rendered: T[];
}

/**
 * Expands every target's static paths (dropping paths another route owns)
 * and renders them through one bounded pool. Shared by build-time SSG
 * snapshots, runtime SSG warm-up and static export.
 */
export async function renderStaticPaths<T>(
  targets: ResolvedRoute[],
  matchRoute: (pathname: string) => { route: ResolvedRoute } | null,
  origin: string,
  render: (route: ResolvedRoute, path: StaticPath) => Promise<T>
): Promise<StaticRenderPass<T>> {
  const pass: StaticRenderPass<T> = { missingParams: [], paramsFailures: [], rendered: [] };
  const expanded = await mapWithConcurrency(targets, STATIC_RENDER_CONCURRENCY, async (route) => {
    try {
      return { paths: await expandStaticPaths(route, matchRoute, origin), route };
    } catch (error) {
      pass.paramsFailures.push({ error, route });
      return { paths: [], route };
    }
  });
  const tasks = expanded.flatMap(({ paths, route }) => {
    if (paths === undefined) {
      pass.missingParams.push(route);
      return [];
    }
    return paths.map((path) => ({ path, route }));
  });
  pass.rendered = await mapWithConcurrency(tasks, STATIC_RENDER_CONCURRENCY, ({ path, route }) =>
    render(route, path)
  );
  return pass;
}
