import type { Context } from "elysia";
import type {
  RuntimeData,
  RuntimePage,
  RuntimeParams,
  RuntimeRoute,
  RuntimeStaticParams,
} from "../../client/internal/runtime-types.ts";
import { mapWithConcurrency } from "../../shared/utils/index.ts";
import type { ResolvedRoute } from "../router/types.ts";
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
    return "/";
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

  let branches: RuntimeParams[] = [{}];
  for (const stage of stages) {
    // Stages are dependent (parent params feed the next stage), while sibling
    // branches are independent and can run through a bounded worker pool.
    // biome-ignore lint/performance/noAwaitInLoops: each stage consumes the previous stage's params
    const branchValues = await mapWithConcurrency(
      branches,
      STATIC_PARAMS_CONCURRENCY,
      async (params) => {
        const values = await stage.run(
          createStaticParamsContext(route, stage.ancestors, params, origin)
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

const knownStaticPaths = new WeakMap<RuntimePage, Promise<Set<string>>>();

/**
 * Whether `config({ dynamicParams: false })` rejects these params because
 * `staticParams()` does not return them. The list is computed once per page
 * module, as Next.js computes it once per build: production keeps it for the
 * process, development adapts a fresh page on every request and so calls
 * `staticParams()` on each one. A failed `staticParams()` is not kept.
 */
export async function isUnknownStaticPath(
  route: ResolvedRoute,
  params: RuntimeParams,
  origin: string
): Promise<boolean> {
  const { page } = route;
  if (page.dynamicParams !== false) {
    return false;
  }
  let paths = knownStaticPaths.get(page);
  if (paths === undefined) {
    paths = resolveStaticParams(route, origin).then(
      (paramSets) => new Set((paramSets ?? []).map((known) => resolvePath(route.pattern, known)))
    );
    knownStaticPaths.set(page, paths);
    paths.catch(() => knownStaticPaths.delete(page));
  }
  return !(await paths).has(resolvePath(route.pattern, params));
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
  if (!DYNAMIC_SEGMENT_RE.test(route.pattern)) {
    paramSets = [{}];
  } else if (hasStaticParams(route)) {
    paramSets = (await resolveStaticParams(route, origin)) ?? [];
  } else {
    return;
  }
  return paramSets
    .map((params) => ({ params, path: resolvePath(route.pattern, params) }))
    .filter(({ path }) => matchRoute(path)?.route === route);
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
