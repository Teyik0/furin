/*
  biome-ignore-all lint/performance/noBarrelFile: one entry for what generated code and
  tests need of the browser runtime.
*/

// `@teyik0/furin/client/internal`: imported by the generated `_hydrate.tsx` and by tests
// that render a component inside a router. Not a public API: any release may change it.

export { parseDeferredNdjson } from "../shared/deferred-ndjson.ts";
export { devHydration, hydrateApp } from "./hydrate-runtime.ts";
export { SSR_FALLBACK_ROUTER } from "./link-component.tsx";
export { RouterProvider } from "./router/provider.tsx";
