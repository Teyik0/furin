// biome-ignore-all lint/performance/noBarrelFile: browser condition for the public furin/rsc entrypoint

export { FurinRscRenderError, isFurinRscRenderError } from "./rsc/render-error.ts";
export * from "./rsc/shared.tsx";

export function renderServerComponent(): never {
  throw new Error("[furin/rsc] renderServerComponent() is server-only");
}

export function createCompositeComponent(): never {
  throw new Error("[furin/rsc] createCompositeComponent() is server-only");
}

/** Like React's client build: server trees never render here, so nothing is cached. */
export function cache<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => TResult
): (...args: TArgs) => TResult {
  return fn;
}
