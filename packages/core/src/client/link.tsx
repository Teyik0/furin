"use client";

// The public `@teyik0/furin/link` entry. `fromCrossJSON`, `parseDeferredNdjson`
// and `findRouteFailure` are re-exported so generated `_hydrate.tsx` files can
// import them from this client-only bundle entry without requiring apps to add
// "seroval" as a direct dependency. Link lives in a leaf module, so internal
// screens can render it without importing the router barrel.
// biome-ignore lint/performance/noBarrelFile: re-exporting router symbols preserves backward compatibility for @teyik0/furin/link consumers
export { fromCrossJSON } from "seroval";
export { parseDeferredNdjson } from "../shared/deferred-ndjson.ts";
export { findRouteFailure } from "../shared/route-matches.ts";
export { Link, SSR_FALLBACK_ROUTER } from "./link-component.tsx";
export * from "./router/index.ts";
