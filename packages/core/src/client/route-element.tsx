import { createElement, type ElementType, type ReactNode } from "react";
import type { ErrorComponent } from "../shared/error.ts";
import type { NotFoundComponent } from "../shared/not-found.ts";
import { pageKey } from "../shared/page-key.ts";
import { type RouteMatchFailure, serializedRouteMatches } from "../shared/route-matches.ts";
import { type BoundaryOptions, wrapSegmentBoundaries } from "./boundaries.tsx";
import { DefaultErrorFallback, DefaultNotFoundFallback } from "./default-screens.tsx";
import { FurinDocumentFallback } from "./document.tsx";
import type { RuntimeData, RuntimeRoute } from "./internal/runtime-types.ts";
import { withRouteSnapshot } from "./route-api.tsx";

/** A segment's own loader data, or why it has none. */
type RouteMatch = { loaderData: RuntimeData; status: "success" } | RouteMatchFailure;

export interface RouteBoundary {
  depth: number;
  error?: ErrorComponent;
  notFound?: NotFoundComponent;
}

export type RootBoundary = Omit<RouteBoundary, "depth">;

export interface RouteElementInput {
  /** Boundaries declared along the route, shallow → deep. */
  boundaries: readonly RouteBoundary[];
  /** Client reset wiring for the interleaved boundaries; `undefined` on the server. */
  boundaryOptions: BoundaryOptions | undefined;
  /** Route chain, index 0 = root. */
  chain: readonly RuntimeRoute[];
  /** Flat render data: the page's props plus `__furinMatches`. */
  data: RuntimeData;
  /** `furin({ i18n })`: `data.locale` is the page's locale, not a loader field. */
  i18n: boolean;
  /** `undefined` when no page matched the URL. */
  page: { component: ElementType; pattern: string } | undefined;
  /** Client navigations only: renders in place of everything below the layout at `depth`. */
  pending?: { component: ElementType; depth: number } | undefined;
  /** Passed to the rendered `.error()` component. */
  reset: () => void;
  /** The root directory's own conventions, used when the root segment failed. */
  rootBoundary: RootBoundary | undefined;
}

function decodeRouteMatches(data: RuntimeData): RouteMatch[] {
  return serializedRouteMatches(data).map((match) =>
    match.status === "success"
      ? {
          loaderData: Object.fromEntries(
            Object.entries(match.fields).map(([field, key]) => [field, data[key]])
          ),
          status: "success",
        }
      : match
  );
}

function segmentProps(matches: readonly RouteMatch[], context: RuntimeData): RuntimeData[] {
  const props: RuntimeData[] = [];
  let inherited: RuntimeData = {};
  for (const match of matches) {
    if (match.status !== "success") {
      break;
    }
    inherited = { ...inherited, ...match.loaderData };
    props.push({ ...inherited, ...context });
  }
  return props;
}

/** `furin({ i18n })`'s `locale` prop; without i18n, `locale` is a loader field like any other. */
function localeOf(data: RuntimeData, i18n: boolean): { locale?: unknown } {
  return i18n ? { locale: data.locale } : {};
}

/**
 * What each layout that loaded receives, root first: its own loader data
 * merged over its ancestors', plus `params`, `path` and `query`.
 */
export function routeSegmentProps(data: RuntimeData, i18n: boolean): RuntimeData[] {
  return segmentProps(decodeRouteMatches(data), {
    ...localeOf(data, i18n),
    params: data.params,
    path: data.path,
    query: data.query,
  });
}

/**
 * Picks the boundary that renders a failure of segment `index`. A segment's
 * own boundary sits inside its layout, so a layout failure bubbles to a
 * shallower boundary, as `error.tsx` does in the Next.js App Router. When no
 * deeper boundary applies, the root directory's boundary (else the built-in
 * screen) renders inside the root layout. The root segment has no layout
 * above it: its failure renders inside the minimal document (`depth: -1`).
 */
export function selectRouteBoundary<Kind extends "error" | "notFound">(
  boundaries: readonly RouteBoundary[],
  rootBoundary: RootBoundary | undefined,
  index: number,
  kind: Kind
): { component: RootBoundary[Kind]; depth: number } {
  const boundary = boundaries.findLast(
    (candidate) => candidate.depth < index && candidate[kind] !== undefined
  );
  return {
    component: boundary?.[kind] ?? rootBoundary?.[kind],
    depth: index === 0 ? -1 : (boundary?.depth ?? 0),
  };
}

function wrapLayout(route: RuntimeRoute | undefined, props: RuntimeData, element: ReactNode) {
  return route?.layout ? createElement(route.layout as ElementType, props, element) : element;
}

/**
 * Wraps `element` in the layouts from `depth` up to the root, inside-out: a
 * boundary sits inside the layout at its depth, so it catches that layout's
 * children but not the layout itself.
 */
function wrapSegments(
  input: RouteElementInput,
  depth: number,
  props: readonly RuntimeData[],
  fallbackProps: RuntimeData,
  element: ReactNode
): ReactNode {
  let wrapped = element;
  for (let layout = depth; layout >= 0; layout -= 1) {
    for (const boundary of input.boundaries.toReversed()) {
      if (boundary.depth === layout) {
        wrapped = wrapSegmentBoundaries(wrapped, boundary, input.boundaryOptions);
      }
    }
    wrapped = wrapLayout(input.chain[layout], props[layout] ?? fallbackProps, wrapped);
  }
  return wrapped;
}

function failureElement(
  failure: RouteMatchFailure,
  component: ErrorComponent | NotFoundComponent | undefined,
  reset: () => void
): ReactNode {
  if (failure.status === "error") {
    return createElement((component as ErrorComponent | undefined) ?? DefaultErrorFallback, {
      error: failure.error,
      reset,
    });
  }
  return createElement((component as NotFoundComponent | undefined) ?? DefaultNotFoundFallback, {
    error: failure.error,
  });
}

/**
 * Builds the route's React tree from its matches. SSR, hydration and client
 * navigation all call this, so they render the same tree for the same payload.
 *
 * Every layout receives its own loader data merged over its ancestors', plus
 * `params`, `path` and `query`, whether the page succeeded or not. The page
 * receives the flat payload.
 */
export function resolveRouteElement(input: RouteElementInput): ReactNode {
  const { boundaries, chain, data, i18n, page } = input;
  const matches = decodeRouteMatches(data);
  const context = {
    ...localeOf(data, i18n),
    params: data.params,
    path: data.path,
    query: data.query,
  };
  const props = segmentProps(matches, context);

  const { pending } = input;
  const index = matches.findIndex((match) => match.status !== "success");
  const failure = matches[index];
  if (failure && failure.status !== "success" && !pending) {
    const { component, depth } = selectRouteBoundary(
      boundaries,
      input.rootBoundary,
      index,
      failure.status
    );
    let element = failureElement(failure, component, input.reset);
    for (let layout = depth; layout >= 0; layout -= 1) {
      element = wrapLayout(chain[layout], props[layout] ?? context, element);
    }
    return depth < 0 ? createElement(FurinDocumentFallback, null, element) : element;
  }

  if (!page) {
    throw new Error("[furin] internal invariant: a successful route render requires a page.");
  }
  const pageProps = Object.fromEntries(
    Object.entries(data).filter(([key]) => !key.startsWith("__furin"))
  );
  // The pending screen keeps the page's tree above it, so shared layouts keep their state.
  const element = pending
    ? wrapSegments(input, pending.depth, props, pageProps, createElement(pending.component))
    : wrapSegments(
        input,
        chain.length - 1,
        props,
        pageProps,
        createElement(page.component, {
          ...pageProps,
          key: pageKey(page.pattern, pageProps, chain.at(-1)?.remountDeps),
        })
      );
  return withRouteSnapshot(element, page.pattern, pageProps);
}
