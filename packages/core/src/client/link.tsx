"use client";

// biome-ignore lint/performance/noBarrelFile: the public `@teyik0/furin/link` entry.
export { Link } from "./link-component.tsx";
export { RouterContext, useRouter } from "./router/context.ts";
export { applyRevalidateHeader } from "./router/link-utils.ts";
export { type Navigate, type NavigateInput, useNavigate } from "./router/navigation.ts";
export type {
  CheckedRouteTo,
  LinkProps,
  Prefetch,
  PreloadStrategy,
  RouteManifest,
  RouteParamsOf,
  RoutePattern,
  RoutePatternOf,
  Router,
  RouterContextValue,
  RouterNavigate,
  RouteSearch,
  RouteSearchOutput,
  RouteTo,
} from "./router/types.ts";
