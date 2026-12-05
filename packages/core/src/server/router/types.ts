import type { RuntimePage, RuntimeRoute } from "../../client/internal/runtime-types.ts";
import type { ErrorComponent } from "../../shared/error.ts";
import type { NotFoundComponent } from "../../shared/not-found.ts";

/**
 * The `.error()` / `.notFound()` / `.pending()` of ONE route on the way to a
 * page, never inherited from a parent: the render layer inserts each boundary
 * at the nesting level of the route that declared it.
 */
export interface SegmentBoundary {
  /** Index of the enclosing layout in routeChain; 0 = the root layout. */
  depth: number;
  error?: ErrorComponent;
  /**
   * The route file when it declares `.error()`: a component reference cannot
   * cross to the client, so the hydrate entry imports it from this module.
   */
  errorPath?: string;
  notFound?: NotFoundComponent;
  /** The route file when it declares `.notFound()`. */
  notFoundPath?: string;
  /** The route file; the pages directory for the root's boundary. */
  path: string;
  /** The route file when it declares `.pending()`. Only the client renders it. */
  pendingPath?: string;
}

/** A layout wrapping a page, from the route manifest. */
export interface ResolvedLayout {
  path: string;
  pattern: string;
}

export interface ResolvedRoute {
  isrCache?: { html: string; generatedAt: number; revalidate: number };
  /** Layouts wrapping the page, shallow → deep, the root excluded. */
  layouts: ResolvedLayout[];
  /**
   * Public field names each routeChain loader may return, inferred by the
   * production build (`null`: no finite key set). Absent in development.
   */
  loaderKeysByLoader?: (string[] | null)[];
  mode: "ssr" | "ssg" | "isr";
  page: RuntimePage;
  path: string;
  pattern: string;
  /** Finite private field names inferred from the request loaders in this chain. */
  requestKeys?: string[];
  /** Request field names for each entry in routeChain, in the same order. */
  requestKeysByLoader?: string[][];
  routeChain: RuntimeRoute[];
  /** Boundaries of the routes that declare one, shallow → deep. */
  segmentBoundaries: SegmentBoundary[];
  ssgHtml?: string;
  tags?: string[];
}

export type ResolvedRoutesSource = ResolvedRoute[] | (() => ResolvedRoute[]);

export interface RootLayout {
  error?: ErrorComponent;
  notFound?: NotFoundComponent;
  path: string;
  route: RuntimeRoute;
}
