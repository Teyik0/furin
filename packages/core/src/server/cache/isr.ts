import { allStateBuckets, currentInstance, type FurinInstance, instanceSlot } from "../instance.ts";
import { createHtmlRouteCache, type ISRCacheEntry } from "./isr-ssg";
import { registerCacheInvalidator } from "./registry";
import type { Cache, CacheGeneration } from "./route-cache";
import { createStoreView, type StoreView } from "./store-view";
import { backgroundResolutions } from "./tagged-value.ts";

interface ISRCacheState {
  cache: Cache<ISRCacheEntry>;
  pendingRevalidations: Map<string, Promise<void>>;
}

export type ISRCacheGeneration = CacheGeneration;

// Per-instance ISR HTML cache — registered against the owning instance's
// invalidator map on first access.
const instanceIsrCache = instanceSlot<ISRCacheState>((instance) => {
  const pendingRevalidations = new Map<string, Promise<void>>();
  const cache = createHtmlRouteCache<ISRCacheEntry>("isr");
  registerCacheInvalidator(cache, instance);
  return { cache, pendingRevalidations };
});

export function isrRouteCache(instance?: FurinInstance): Cache<ISRCacheEntry> {
  return instanceIsrCache(instance ?? currentInstance()).cache;
}

/** Raw store view over the current instance's ISR cache. */
export const isrCache: StoreView<ISRCacheEntry> = createStoreView(
  () => instanceIsrCache(currentInstance()).cache.store
);

export function getISRCache(key: string): ISRCacheEntry | undefined {
  return instanceIsrCache(currentInstance()).cache.get(key);
}

export function deleteISRCache(key: string): boolean {
  return instanceIsrCache(currentInstance()).cache.delete(key);
}

export function setISRCache(key: string, entry: ISRCacheEntry): void {
  instanceIsrCache(currentInstance()).cache.set(key, entry);
}

export function captureISRCacheGeneration(key: string): ISRCacheGeneration {
  return instanceIsrCache(currentInstance()).cache.captureGeneration(key);
}

export function releaseISRCacheGeneration(key: string, generation: ISRCacheGeneration): void {
  instanceIsrCache(currentInstance()).cache.releaseGeneration(key, generation);
}

export function setISRCacheIfGenerationUnchanged(
  key: string,
  entry: ISRCacheEntry,
  generation: ISRCacheGeneration
): boolean {
  releaseISRCacheGeneration(key, generation);
  if (!generation.valid) {
    return false;
  }
  instanceIsrCache(currentInstance()).cache.set(key, entry);
  return true;
}

export function pendingISRRevalidations(): Map<string, Promise<void>> {
  return instanceIsrCache(currentInstance()).pendingRevalidations;
}

export function clearPendingISRRevalidations(instance?: FurinInstance): void {
  instanceIsrCache(instance ?? currentInstance()).pendingRevalidations.clear();
}

/** Background work that outlives its response: regenerations, and `i18n.revalidate` reads. */
export function hasPendingISRRevalidations(): boolean {
  return (
    backgroundResolutions().length > 0 ||
    allStateBuckets().some((instance) => instanceIsrCache(instance).pendingRevalidations.size > 0)
  );
}

export async function waitForPendingISRRevalidations(): Promise<void> {
  const pending = [
    ...backgroundResolutions(),
    ...allStateBuckets().flatMap((instance) => [
      ...instanceIsrCache(instance).pendingRevalidations.values(),
    ]),
  ];
  if (pending.length === 0) {
    return;
  }
  await Promise.allSettled(pending);
  await Bun.sleep(1);
}
