import type { RuntimePage, RuntimeRoute } from "../../client/internal/runtime-types.ts";
import type { HeadOptions, RenderingMode } from "../../client.ts";
import type { ErrorComponent } from "../../shared/error.ts";
import type { NotFoundComponent } from "../../shared/not-found.ts";
import type { RemountDependency } from "../../shared/page-key.ts";
import type { RoutePending } from "../../shared/pending.ts";
import type { RootLayout } from "./types.ts";

interface DefinedRouteTerminal {
  __type: "FURIN_ROUTE";
  component: (...args: never[]) => React.ReactNode;
  dynamicParams?: boolean;
  elysia: object;
  errorComponent?: ErrorComponent;
  head?: (...args: never[]) => HeadOptions;
  layout?: (...args: never[]) => React.ReactNode;
  loader?: (...args: never[]) => unknown;
  loaderDeps?: (query: never) => object;
  mode?: RenderingMode;
  notFoundComponent?: NotFoundComponent;
  page?: (...args: never[]) => React.ReactNode;
  pending?: RoutePending;
  remountDeps?: (context: never) => readonly RemountDependency[];
  requestLoader?: (...args: never[]) => unknown;
  revalidate?: number;
  schemas?: { params?: unknown; query?: unknown };
  staleTime?: number;
  staticParams?: (context: never) => Promise<readonly unknown[]> | readonly unknown[];
  tags?: readonly string[];
}

function copyTags(tags: readonly string[] | undefined): string[] | undefined {
  return tags ? [...tags] : undefined;
}

export function isDefinedRouteTerminal(value: unknown): value is DefinedRouteTerminal {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<DefinedRouteTerminal>;
  return (
    candidate.__type === "FURIN_ROUTE" &&
    typeof candidate.component === "function" &&
    typeof candidate.elysia === "object" &&
    candidate.elysia !== null
  );
}

export function adaptDefinedLayout(
  route: DefinedRouteTerminal,
  parent: RuntimeRoute | undefined,
  sourcePath?: string
): RuntimeRoute {
  const component = route.component as RuntimeRoute["layout"];
  return {
    __type: "FURIN_ROUTE",
    errorComponent: route.errorComponent,
    head: route.head as RuntimeRoute["head"],
    layout: component,
    loader: route.loader as RuntimeRoute["loader"],
    mode: route.mode,
    notFoundComponent: route.notFoundComponent,
    params: route.schemas?.params,
    ...(parent ? { parent } : {}),
    pending: route.pending,
    query: route.schemas?.query,
    requestLoader: route.requestLoader as RuntimeRoute["requestLoader"],
    revalidate: route.revalidate,
    sourcePath,
    staleTime: route.staleTime,
    staticParams: route.staticParams as RuntimeRoute["staticParams"],
    tags: copyTags(route.tags),
  };
}

export function adaptDefinedPage(route: DefinedRouteTerminal, parent: RuntimeRoute): RuntimePage {
  const component = route.component as RuntimePage["component"];
  const head = route.head as RuntimePage["head"];
  return {
    __type: "FURIN_PAGE",
    _route: {
      __type: "FURIN_ROUTE",
      params: route.schemas?.params,
      parent,
      loaderDeps: route.loaderDeps as RuntimeRoute["loaderDeps"],
      query: route.schemas?.query,
      remountDeps: route.remountDeps as RuntimeRoute["remountDeps"],
      requestLoader: route.requestLoader as RuntimeRoute["requestLoader"],
    },
    component,
    dynamicParams: route.dynamicParams,
    errorComponent: route.errorComponent,
    head,
    loader: route.loader as RuntimePage["loader"],
    mode: route.mode,
    notFoundComponent: route.notFoundComponent,
    pending: route.pending,
    revalidate: route.revalidate,
    staticParams: route.staticParams as RuntimePage["staticParams"],
    tags: copyTags(route.tags),
  };
}

/** The root layout from the root route file's `route` export. */
export function adaptRootLayout(route: DefinedRouteTerminal, path: string): RootLayout {
  const rootRoute = adaptDefinedLayout(route, undefined, path);
  return {
    error: rootRoute.errorComponent,
    notFound: rootRoute.notFoundComponent,
    path,
    route: rootRoute,
  };
}

export function invalidNestedLayoutError(layoutPath: string): Error {
  return new Error(
    `[furin] ${layoutPath}: a layout file must export \`route = defineRoute(id).config({ mode }).layout(({ children }) => ...)\`, with the file's id. For example, in board/route.tsx:
  export const route = defineRoute("/board")
    .config({ mode: "ssr" })
    .layout(({ children }) => <section>{children}</section>);`
  );
}

/** A layout wrapping a page: its file and the file's `route` export. */
export interface RouteChainLayout {
  path: string;
  route: unknown;
}

/**
 * The page with its route chain, `parent` → `layouts` (shallow → deep) → the
 * page, from each file's `route` export. The one builder of route chains, for
 * production, the page scan and development requests. `undefined` when `page`
 * is not a `.page()` route.
 */
export function buildRouteChain(
  parent: RuntimeRoute,
  layouts: readonly RouteChainLayout[],
  page: unknown
): RuntimePage | undefined {
  if (!isDefinedRouteTerminal(page) || typeof page.page !== "function") {
    return;
  }
  const layoutParent = layouts.reduce((current, { path, route }) => {
    if (!isDefinedRouteTerminal(route) || typeof route.layout !== "function") {
      throw invalidNestedLayoutError(path);
    }
    return adaptDefinedLayout(route, current, path);
  }, parent);
  return adaptDefinedPage(page, layoutParent);
}
