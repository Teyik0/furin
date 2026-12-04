// biome-ignore-all lint/performance/noBarrelFile: furin/rsc is the public RSC entrypoint

import { createElement, type ReactNode } from "react";
import { encodeFlight, getActiveServerCodec } from "./rsc/codec.ts";
import { installClientCodec } from "./rsc/server-client-codec.ts";
import {
  type CompositeComponentSource,
  createRenderableSource,
  createRscSourceState,
  type RenderableServerComponent,
} from "./rsc/shared.tsx";
import { type CompositeProps, createSlotProxy } from "./rsc/slot-proxy.ts";
import { RSC_SOURCE } from "./rsc/symbols.ts";

installClientCodec();

export { FurinRscRenderError, isFurinRscRenderError } from "./rsc/render-error.ts";
// react-doctor-disable-next-line react-doctor/only-export-components
export * from "./rsc/shared.tsx";

/**
 * React's `cache()` for server trees: the app's `react` only ships the client
 * `cache()`, which never dedupes. Outside a Flight render it calls `fn` directly.
 */
export function cache<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => TResult
): (...args: TArgs) => TResult {
  return (...args) => {
    const codec = getActiveServerCodec();
    return codec === undefined ? fn(...args) : codec.cache(fn)(...args);
  };
}

export interface ServerRenderOptions {
  /** Stops the render, e.g. the request's signal when the client goes away. */
  signal: AbortSignal;
}

export async function renderServerComponent<TNode extends ReactNode>(
  node: TNode,
  options?: ServerRenderOptions
): Promise<RenderableServerComponent<TNode>> {
  const bytes = await encodeFlight(node, options?.signal, "renderServerComponent");
  return createRenderableSource<TNode>(createRscSourceState("renderable", bytes));
}

export async function createCompositeComponent<TProps extends object & CompositeProps<TProps>>(
  component: (props: TProps) => ReactNode | Promise<ReactNode>,
  options?: ServerRenderOptions
): Promise<CompositeComponentSource<TProps>> {
  const proxy = createSlotProxy<TProps>();
  function CompositeServerTree(): ReactNode | Promise<ReactNode> {
    return component(proxy);
  }
  const bytes = await encodeFlight(
    createElement(CompositeServerTree),
    options?.signal,
    "createCompositeComponent"
  );
  return { [RSC_SOURCE]: createRscSourceState("composite", bytes) };
}
