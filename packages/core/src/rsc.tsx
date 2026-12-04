// biome-ignore-all lint/performance/noBarrelFile: furin/rsc is the public RSC entrypoint

import { createElement, type ReactNode } from "react";
import { encodeFlight, getActiveServerCodec } from "./rsc/codec.ts";
import { installClientCodec } from "./rsc/server-client-codec.ts";
import {
  type CompositeComponentSource,
  createRenderableSource,
  decodeFlightBytes,
  type RenderableServerComponent,
} from "./rsc/shared.tsx";
import { type CompositePropsWithSupportedChildren, createSlotProxy } from "./rsc/slot-proxy.ts";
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

export async function renderServerComponent<TNode extends ReactNode>(
  node: TNode
): Promise<RenderableServerComponent<TNode>> {
  const bytes = await encodeFlight(node, undefined, "renderServerComponent");
  return createRenderableSource<TNode>({
    bytes,
    kind: "renderable",
    tree: decodeFlightBytes(bytes),
  });
}

export async function createCompositeComponent<TProps extends object>(
  component: (props: CompositePropsWithSupportedChildren<TProps>) => ReactNode | Promise<ReactNode>
): Promise<CompositeComponentSource<TProps>> {
  const proxy = createSlotProxy<CompositePropsWithSupportedChildren<TProps>>();
  function CompositeServerTree(): ReactNode | Promise<ReactNode> {
    return component(proxy);
  }
  const bytes = await encodeFlight(
    createElement(CompositeServerTree),
    undefined,
    "createCompositeComponent"
  );
  return {
    [RSC_SOURCE]: {
      bytes,
      kind: "composite",
      tree: decodeFlightBytes(bytes),
    },
  };
}
