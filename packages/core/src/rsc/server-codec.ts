import React from "react";
import { renderToReadableStream } from "react-server-dom-webpack/server.node";
import { clientReferenceManifest } from "./client-references.ts";
import type { FlightRenderSession } from "./flight-drain.ts";

export interface HooksDispatcherSlot {
  H: unknown;
}

interface HooksDispatcher {
  [hook: string]: (...args: unknown[]) => unknown;
}

const namedDispatchers = new WeakSet<object>();

/** Flight throws one anonymous error for every client-only hook: name the hook instead. */
function nameClientOnlyHooks(dispatcher: unknown): void {
  if (typeof dispatcher !== "object" || dispatcher === null || namedDispatchers.has(dispatcher)) {
    return;
  }
  namedDispatchers.add(dispatcher);
  const hooks = dispatcher as HooksDispatcher;
  // Flight's dispatcher shares one throwing implementation between its unsupported hooks.
  if (hooks.useState !== hooks.useReducer) {
    return;
  }
  const clientOnly = new Set([hooks.useState, hooks.useContext]);
  for (const [hook, implementation] of Object.entries(hooks)) {
    if (clientOnly.has(implementation)) {
      hooks[hook] = () => {
        throw new TypeError(`${hook}() is a client-only React hook.`);
      };
    }
  }
}

// biome-ignore lint/performance/noBarrelFile: the codec hands its react-server cache() to furin/rsc
export { cache } from "react";

/**
 * This codec bundles React's react-server build, but server components import
 * the app's `react`. Flight installs its hooks dispatcher on the app's React
 * too, so `use()` and `useId()` from plain `react` work inside server trees.
 */
export function shareHooksDispatcher(appInternals: HooksDispatcherSlot): void {
  Object.defineProperty(
    Reflect.get(React, "__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"),
    "H",
    {
      configurable: true,
      get: () => appInternals.H,
      set: (dispatcher: unknown) => {
        nameClientOnlyHooks(dispatcher);
        appInternals.H = dispatcher;
      },
    }
  );
}

export function renderFlight(model: unknown, signal: AbortSignal | undefined): FlightRenderSession {
  let firstRenderError: unknown;
  let renderErrorReported = false;
  const onError = (error: unknown): undefined => {
    if (!renderErrorReported) {
      firstRenderError = error;
      renderErrorReported = true;
    }
  };
  const stream = renderToReadableStream(model, clientReferenceManifest, {
    onError,
    ...(signal === undefined ? {} : { signal }),
  });
  return {
    getRenderError: () => ({ error: firstRenderError, reported: renderErrorReported }),
    stream,
  };
}
