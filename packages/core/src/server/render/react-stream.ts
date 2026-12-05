import { AsyncLocalStorage } from "node:async_hooks";
import { renderToReadableStream as renderReactStream } from "react-dom/server";
import { setClientModuleNonceResolver } from "../../client/client-module.ts";
import { computeErrorDigest } from "../../shared/digest.ts";
import { getLogger } from "../context-logger.ts";

const renderNonces = new AsyncLocalStorage<string | undefined>();
setClientModuleNonceResolver(() => renderNonces.getStore());

/**
 * React `onError` for every server render: logs the error on the request
 * logger and returns its digest, which React streams to the client so the
 * boundary's `digest` matches the server log. An abort is not a render error.
 */
export function reportRenderError(
  error: unknown,
  signal: AbortSignal | undefined
): string | undefined {
  if (signal?.aborted) {
    return;
  }
  const digest = computeErrorDigest(error);
  getLogger().error(error instanceof Error ? error : new Error(String(error)), {
    furin: { digest },
  });
  return digest;
}

/** Keep module preloads in the same nonce scope as React's streamed scripts. */
export function renderToReadableStream(
  element: Parameters<typeof renderReactStream>[0],
  options: { nonce: string | undefined; signal?: AbortSignal }
): ReturnType<typeof renderReactStream> {
  return renderNonces.run(options.nonce, () =>
    renderReactStream(element, {
      ...options,
      onError: (error) => reportRenderError(error, options.signal),
    })
  );
}
