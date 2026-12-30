import type React from "react";
import type { HeadOptions, RenderingMode } from "../../client.ts";
import type { RequestLoaderContext } from "../../define-route.ts";
import type { ErrorComponent } from "../../shared/error.ts";
import type { NotFoundComponent } from "../../shared/not-found.ts";
import type { RemountDeps } from "../../shared/page-key.ts";
import type { RoutePending } from "../../shared/pending.ts";

/**
 * Loader data after type erasure: field name → value. Each route declares the
 * real shape through `defineRoute`; the runtime only relies on string keys.
 */
export interface RuntimeData {
  [field: string]: unknown;
}

type Awaitable<T> = Promise<T> | T;

export interface RuntimeParams {
  [key: string]: string;
}

export type RuntimeStaticParams = (
  context: RuntimeData & { params: RuntimeParams }
) => Awaitable<readonly RuntimeParams[]>;

export interface RuntimeRoute {
  __type: "FURIN_ROUTE";
  /** TanStack style: `.error()` of the route. */
  errorComponent?: ErrorComponent;
  /** ISR: age (s) from which a cached render is rendered again before it is served. */
  expire?: number;
  /** Server only: the layout's `head()`, merged under its descendants' heads. */
  head?: (ctx: RuntimeData) => HeadOptions;
  layout?: React.FC<RuntimeData & { children: React.ReactNode }>;
  loader?: (ctx: RuntimeData) => Awaitable<RuntimeData>;
  mode?: RenderingMode;
  /** TanStack style: `.notFound()` of the route. */
  notFoundComponent?: NotFoundComponent;
  params?: unknown;
  parent?: RuntimeRoute;
  /** TanStack style: `.pending()` of the route. */
  pending?: RoutePending;
  query?: unknown;
  remountDeps?: RemountDeps<object, object>;
  requestLoader?: (ctx: RequestLoaderContext) => Awaitable<object>;
  revalidate?: number;
  sourcePath?: string;
  /** SSR layouts: how long (ms) a client navigation may keep the data they loaded. */
  staleTime?: number;
  staticParams?: RuntimeStaticParams;
  tags?: string[];
}

export interface RuntimePage {
  __type: "FURIN_PAGE";
  _route: RuntimeRoute;
  component: React.FC<RuntimeData>;
  /** `config({ dynamicParams: false })`: only `staticParams()` paths render. */
  dynamicParams?: boolean;
  errorComponent?: ErrorComponent;
  /** ISR: age (s) from which a cached render is rendered again before it is served. */
  expire?: number;
  head?: (ctx: RuntimeData) => HeadOptions;
  loader?: (ctx: RuntimeData) => Awaitable<RuntimeData>;
  mode?: RenderingMode;
  notFoundComponent?: NotFoundComponent;
  pending?: RoutePending;
  revalidate?: number;
  staticParams?: RuntimeStaticParams;
  tags?: string[];
}
