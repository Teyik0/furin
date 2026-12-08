/*
  biome-ignore-all lint/performance/noBarrelFile: client.ts is the canonical DX
  entry for furin/client consumers, not a generic internal barrel.
*/

export {
  type ClientModule,
  clientModule,
  preloadClientModule,
} from "./client/client-module.ts";
export { defineRootRoute, defineRoute } from "./client/define-route.ts";
export {
  type DocumentAssets,
  DocumentProvider,
  type DocumentState,
  HeadContent,
  Scripts,
} from "./client/document.tsx";
export {
  type HotComponentRegistry,
  reconcileHotComponentRegistry,
  updateHotComponent,
} from "./client/hmr.ts";
/** @internal Called by the generated `_hydrate.tsx` entry; not a public API. */
export { devHydration, hydrateApp } from "./client/hydrate-runtime.ts";
export { getLocale, useLocale } from "./client/locale.ts";
export { useMutation } from "./client/mutation.ts";
export { useInfiniteQuery, useQuery } from "./client/query.tsx";
export type { LiveQuery } from "./client/query-store.ts";
export { getRouteApi } from "./client/route-api.tsx";
export { furinSync, type OptimisticCache, type SyncCallOptions } from "./client/sync.ts";
export {
  createSyncClient,
  type SyncClient,
  SyncClientError,
  type SyncClientOptions,
  type SyncConnectionState,
  type SyncQueryState,
  type SyncReconnectOptions,
  type SyncSocket,
} from "./client/sync-client.ts";
export { Await, useAsyncError, useAsyncValue } from "./shared/await.tsx";

export { type DeferredData, defer, isDeferred } from "./shared/defer.ts";

export type RenderingMode = "ssr" | "ssg" | "isr";

export type MetaDescriptor =
  | { charSet: "utf-8" }
  | { title: string }
  | { name: string; content: string }
  | { property: string; content: string }
  | { httpEquiv: string; content: string }
  | { "script:ld+json": object }
  | { tagName: "meta" | "link"; [name: string]: string | undefined };

export interface HeadOptions {
  links?: Array<{ rel: string; href: string; [key: string]: string }>;
  meta?: MetaDescriptor[];
  /**
   * Inline scripts injected into `<head>`.
   *
   * Server rendering inserts `children` as raw script content. Client rendering
   * passes `children` to React as text, not as HTML.
   *
   * **Security warning:** Never pass user-controlled or loader-derived data
   * here without sanitisation.
   */
  scripts?: Array<{
    src?: string;
    type?: string;
    children?: string;
    [key: string]: string | undefined;
  }>;
  /**
   * Inline styles injected into `<head>`.
   *
   * **Security warning:** `children` is injected as raw HTML — never pass
   * user-controlled or loader-derived data here without sanitisation.
   */
  styles?: Array<{ type?: string; children: string }>;
}
