import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AnyElysia, Elysia } from "elysia";
import { type FurinI18nOptions, type FurinOptions, furin } from "../../src/furin.ts";
import type { RouteInstanceSpec } from "../../src/plugin/route-manifest.ts";
import { materializedRouteModuleSource } from "../../src/plugin/route-registry.ts";
import type { PageCacheAdapter } from "../../src/server/cache/page-cache.ts";
import { localizeRoutes, staticI18nTags } from "../../src/server/i18n.ts";
import { allInstances, type FurinInstance } from "../../src/server/instance.ts";
import {
  __setCompileContext,
  type CompileContext,
  type CompiledModule,
} from "../../src/server/internal.ts";
import { scanPages } from "../../src/server/router/discovery.ts";
import type { FurinSyncOption } from "../../src/server/sync/config.ts";

const TEMPLATE =
  '<!doctype html><html><head><!--furin-head--></head><body><div id="root"><!--ssr-outlet--></div><script type="module" src="/_client/entry.js"></script></body></html>';
const TMP_ROOT = resolve(import.meta.dir, "../../.tmp-tests");
/** No asset directory exists for these virtual apps. */
const PLATFORM_ASSETS: NonNullable<CompileContext["adapter"]> = {
  capabilities: { assets: "platform", publicCache: "framework", websocket: true },
  name: "test",
};

type SegmentBoundaryMetadata = NonNullable<
  CompileContext["routeMetadata"]
>[string]["segmentBoundaries"][number];

/** A route terminal from `defineRoute("/")` / `defineRootRoute()`. */
interface RouteTerminal {
  elysia: AnyElysia;
  errorComponent?: unknown;
  notFoundComponent?: unknown;
  pending?: unknown;
}

/** The boundary a build records for a route's `.error()` / `.notFound()` / `.pending()`. */
function routeBoundary(
  route: RouteTerminal,
  depth: number,
  modulePath: string,
  path: string
): SegmentBoundaryMetadata[] {
  if (!(route.errorComponent || route.notFoundComponent || route.pending)) {
    return [];
  }
  return [
    {
      depth,
      errorPath: route.errorComponent ? modulePath : undefined,
      notFoundPath: route.notFoundComponent ? modulePath : undefined,
      path,
      pendingPath: route.pending ? modulePath : undefined,
    },
  ];
}

export interface ProductionPage {
  /**
   * Intermediate layout above the page, mounted as `<segment>/route.tsx`.
   * The page's URL is still `pattern`.
   */
  layout?: {
    route: RouteTerminal;
    segment: string;
  };
  pattern: string;
  /** Private field names the build would infer from the chain's request loaders. */
  requestKeys?: string[];
  route: RouteTerminal;
}

export interface ProductionAppOptions {
  buildId: string;
  pageCache?: PageCacheAdapter;
  pages: readonly ProductionPage[];
  prefix?: string;
  root: RouteTerminal;
  site?: FurinOptions["site"];
  ssgCache?: CompileContext["ssgCache"];
  sync?: FurinSyncOption;
}

interface MountedApp {
  app: AnyElysia;
  instance: FurinInstance;
}

function pageMode(route: RouteTerminal): "isr" | "ssg" | "ssr" {
  return (route as RouteTerminal & { mode: "isr" | "ssg" | "ssr" }).mode;
}

async function mount(
  context: CompileContext,
  pagesDir: string,
  pageCache: PageCacheAdapter | undefined,
  sync: FurinSyncOption | undefined,
  beforeHandle: FurinOptions["beforeHandle"],
  i18n?: FurinI18nOptions,
  site?: FurinOptions["site"]
): Promise<MountedApp> {
  __setCompileContext(context);
  const app = new Elysia().use(
    await furin({
      beforeHandle,
      i18n,
      pageCache,
      pagesDir,
      prefix: context.prefix,
      site,
      style: "tanstack",
      sync,
    })
  );
  // Furin stores pagesDir with POSIX separators on every platform.
  const instance = allInstances().find(
    (candidate) => candidate.pagesDir === pagesDir.replaceAll("\\", "/")
  );
  if (!instance) {
    throw new Error(`[test] furin() did not register a runtime for ${pagesDir}`);
  }
  return { app, instance };
}

/**
 * Mounts route terminals through a real production `furin()`, the way a build
 * composes them: virtual page modules in a compile context, each page's own
 * `route.elysia` as its native route.
 */
export function mountProductionApp(options: ProductionAppOptions): Promise<MountedApp> {
  const pagesDir = `/furin-virtual/${crypto.randomUUID()}`;
  const rootPath = `${pagesDir}/__root.tsx`;
  const modules: { [path: string]: CompiledModule } = { [rootPath]: { route: options.root } };
  const routes: CompileContext["routes"] = [];
  const routeMetadata: NonNullable<CompileContext["routeMetadata"]> = {};
  const nativeRoutes = new Elysia();
  for (const [index, page] of options.pages.entries()) {
    const directory = page.layout ? `${pagesDir}/${page.layout.segment}` : pagesDir;
    const segmentBoundaries = routeBoundary(options.root, 0, rootPath, pagesDir);
    const layouts: { path: string; pattern: string }[] = [];
    if (page.layout) {
      const layoutPath = `${directory}/route.tsx`;
      modules[layoutPath] = { route: page.layout.route };
      layouts.push({ path: layoutPath, pattern: `/${page.layout.segment}` });
      segmentBoundaries.push(...routeBoundary(page.layout.route, 0, layoutPath, layoutPath));
    }
    const path = `${directory}/page-${index}.tsx`;
    modules[path] = { route: page.route };
    segmentBoundaries.push(...routeBoundary(page.route, layouts.length, path, path));
    routes.push({ mode: pageMode(page.route), path, pattern: page.pattern });
    routeMetadata[path] = { layouts, requestKeys: page.requestKeys, segmentBoundaries };
    nativeRoutes.use(new Elysia({ prefix: page.pattern }).use(page.route.elysia));
  }
  return mount(
    {
      buildId: options.buildId,
      modules,
      nativeRoutes,
      prefix: options.prefix,
      rootPath,
      routeMetadata,
      adapter: PLATFORM_ASSETS,
      routes,
      ssgCache: options.ssgCache,
      templateHtml: TEMPLATE,
    },
    pagesDir,
    options.pageCache,
    options.sync,
    undefined,
    undefined,
    options.site
  );
}

/**
 * Mounts a pages directory through a real production `furin()`: the compile
 * context a build would emit, with the build's own Elysia route composition.
 */
export async function mountProductionPages(
  instance: RouteInstanceSpec,
  buildId: string,
  beforeHandle?: FurinOptions["beforeHandle"],
  i18n?: FurinI18nOptions,
  site?: FurinOptions["site"],
  pageCache?: PageCacheAdapter
): Promise<MountedApp> {
  const scanned = await scanPages(instance);
  const { root } = scanned;
  // The build localizes an i18n mount's page patterns.
  const routes = i18n ? localizeRoutes(scanned.routes, staticI18nTags(i18n)) : scanned.routes;
  const paths = new Set<string | undefined>([root.path]);
  const routeMetadata: NonNullable<CompileContext["routeMetadata"]> = {};
  for (const route of routes) {
    paths.add(route.path);
    for (const entry of route.routeChain) {
      paths.add(entry.sourcePath);
    }
    for (const boundary of route.segmentBoundaries) {
      paths.add(boundary.errorPath);
      paths.add(boundary.notFoundPath);
      paths.add(boundary.pendingPath);
    }
    routeMetadata[route.path] = {
      layouts: route.layouts,
      requestKeys: route.requestKeys,
      requestKeysByLoader: route.requestKeysByLoader,
      segmentBoundaries: route.segmentBoundaries.map(
        ({ depth, errorPath, notFoundPath, path, pendingPath }) => ({
          depth,
          errorPath,
          notFoundPath,
          path,
          pendingPath,
        })
      ),
    };
  }
  const modules: { [path: string]: CompiledModule } = {};
  await Promise.all(
    [...paths].map(async (path) => {
      if (path !== undefined) {
        modules[path] = await import(path);
      }
    })
  );
  mkdirSync(TMP_ROOT, { recursive: true });
  const routesModule = join(TMP_ROOT, `native-routes-${crypto.randomUUID()}.ts`);
  writeFileSync(routesModule, await materializedRouteModuleSource({ ...instance, prefix: "" }));
  const { furinApp } = (await import(routesModule)) as { furinApp: AnyElysia };
  return mount(
    {
      buildId,
      modules,
      nativeRoutes: furinApp,
      rootPath: root.path,
      routeMetadata,
      adapter: PLATFORM_ASSETS,
      routes: routes.map(({ mode, path, pattern }) => ({ mode, path, pattern })),
      templateHtml: TEMPLATE,
    },
    root.path.slice(0, root.path.lastIndexOf("/")),
    pageCache,
    undefined,
    beforeHandle,
    i18n,
    site
  );
}
