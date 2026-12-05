import type { Context } from "elysia";
import { resume } from "react-dom/server.edge";
import { prerender } from "react-dom/static.edge";
import { fromCrossJSON, toCrossJSON } from "seroval";
import type { QueryStore, SentRead } from "../../client/query-store.ts";
import { computeErrorDigest } from "../../shared/digest.ts";
import { physicalPath } from "../../shared/prefix.ts";
import { parseRouteFrameLines, serializeRouteFrames } from "../../shared/route-frame.ts";
import { ROUTE_MATCHES_KEY } from "../../shared/route-matches.ts";
import type { SearchRouteMetadata } from "../../shared/search-params.ts";
import { queryTagsFromData } from "../../shared/sync-query.ts";
import { getLogger } from "../context-logger.ts";
import { currentInstance } from "../instance.ts";
import type { ResolvedRoute, RootLayout } from "../router/types.ts";
import { useRequestCspNonce } from "../security/csp.ts";
import { withLoaderQueries } from "../sync/query-context.ts";
import { buildQueryHandoffBlock, resolvePath } from "./assemble.ts";
import { withDocumentState } from "./document.tsx";
import {
  hasMixedLoaderModes,
  type LoaderResult,
  runPublicLoaders,
  runSegmentPublicLoaders,
} from "./loaders.ts";
import { isPprResumeState, type PprResumeState } from "./ppr-request.ts";
import { assertDeferredModeAllowed, prepareRender } from "./prepare-render.ts";
import { withRequestLoaderData } from "./request-loaders.ts";
import {
  buildSsrTransportScripts,
  injectAfterEntry,
  reactFlushes,
  writeDeferredSsrChunks,
} from "./ssr-transport.ts";

const DOCUMENT_END = "</body></html>";

/** Shell and resume state are one cache value; neither is updated independently. */
export interface PprArtifact {
  cachedAt: number;
  html: string;
  state: PprResumeState;
  tags?: string[];
}

export type PprResult = PprArtifact | Exclude<LoaderResult, { type: "data" }>;

export function isPprArtifact(value: unknown): value is PprArtifact {
  if (!value || typeof value !== "object") {
    return false;
  }
  const artifact = value as { html?: unknown; cachedAt?: unknown; state?: unknown };
  return (
    typeof artifact.html === "string" &&
    typeof artifact.cachedAt === "number" &&
    isPprResumeState(artifact.state)
  );
}

export async function pprPublicResult(
  state: PprResumeState
): Promise<Extract<LoaderResult, { type: "data" }>> {
  const lines = state.data.trimEnd().split("\n");
  const parsed = await parseRouteFrameLines(lines.shift() as string, () =>
    Promise.resolve(lines.shift())
  );
  await parsed.completion;
  return {
    deferredPromises: undefined,
    headers: {},
    syncData: parsed.syncData,
    type: "data",
  };
}

function postponedRequestData(controller: AbortController, reason: Error): Promise<never> {
  const pending = new Promise<never>(() => {
    /* Deliberately unresolved public placeholder. */
  });
  // Any consumer postpones the shell: `<Await>` subscribes through `catch`.
  const postpone = () => queueMicrotask(() => controller.abort(reason));
  return {
    [Symbol.toStringTag]: "Promise",
    catch: (rejected) => {
      postpone();
      return pending.catch(rejected);
    },
    finally: (callback) => {
      postpone();
      return pending.finally(callback);
    },
    // biome-ignore lint/suspicious/noThenProperty: React and await must observe this intentionally postponed thenable.
    then: (fulfilled, rejected) => {
      postpone();
      return pending.then(fulfilled, rejected);
    },
  };
}

function runShellLoaders(route: ResolvedRoute, ctx: Context): Promise<LoaderResult> {
  return hasMixedLoaderModes(route)
    ? runSegmentPublicLoaders(route, ctx)
    : runPublicLoaders(route, ctx);
}

function assertCompleteShell(html: string, postponed: boolean, postponeReason: Error): void {
  if (html.startsWith("<!DOCTYPE html><html") && html.endsWith(DOCUMENT_END)) {
    return;
  }
  // A request field read outside Suspense postpones the whole shell.
  throw postponed
    ? postponeReason
    : new Error("[furin] PPR requires a complete root HTML document.");
}

export async function prerenderPprDocument(
  route: ResolvedRoute,
  ctx: Context,
  root: RootLayout,
  buildId: string,
  searchRoutes: SearchRouteMetadata[] | undefined,
  basePath: string | undefined,
  publicResult: LoaderResult | undefined
): Promise<PprResult> {
  const result = publicResult ?? (await runShellLoaders(route, ctx));
  if (result.type !== "data") {
    return result;
  }
  assertDeferredModeAllowed(route, result.deferredPromises);
  const controller = new AbortController();
  const reason = new Error(
    "[furin] PPR requestLoader fields must be consumed inside a Suspense boundary."
  );
  if (route.requestKeys === undefined && route.routeChain.some((entry) => entry.requestLoader)) {
    throw new Error(`[furin] Missing requestLoader field metadata for ${route.pattern}.`);
  }
  const requestKeys = route.requestKeys ?? [];
  for (const key of requestKeys) {
    if (Object.hasOwn(result.syncData, key) || Object.hasOwn(result.deferredPromises ?? {}, key)) {
      throw new Error(
        `[furin] requestLoader field "${key}" collides with public loader data in ${route.pattern}.`
      );
    }
  }
  const postponed = Object.fromEntries(
    requestKeys.map((key) => [key, postponedRequestData(controller, reason)])
  );
  const prepared = await prepareRender(
    route,
    ctx,
    root,
    basePath,
    false,
    withLoaderQueries({ ...result, deferredPromises: postponed }, result),
    searchRoutes
  );
  if (prepared instanceof Response) {
    return { response: prepared, type: "redirect" };
  }
  if (prepared.status !== 200) {
    return {
      error: new Error(prepared.errorMessage ?? "PPR render failed"),
      headers: prepared.headers,
      message: "Something went wrong",
      status: prepared.status,
      syncData: { ...prepared.syncData, [ROUTE_MATCHES_KEY]: [] },
      type: "error",
    };
  }
  let renderError: unknown;
  const output = await prerender(
    withDocumentState(
      prepared.element,
      prepared.assets,
      prepared.headData,
      undefined,
      prepared.queries
    ),
    {
      onError: (error) => {
        if (error !== reason) {
          renderError = error;
        }
      },
      signal: controller.signal,
    }
  );
  if (renderError !== undefined) {
    throw renderError;
  }
  const html = await new Response(output.prelude).text();
  assertCompleteShell(html, controller.signal.aborted, reason);
  const scripts = buildSsrTransportScripts(result.syncData, requestKeys, true, false);
  const openDocument = html.slice(0, -DOCUMENT_END.length);
  const handoffs = buildQueryHandoffBlock(prepared.queries);
  const shell = injectAfterEntry(
    openDocument,
    scripts.runtimeScripts + handoffs,
    openDocument.length,
    prepared.assets.entryModule !== undefined
  );
  if (shell === undefined) {
    throw new Error("[furin] PPR shell is missing its hydration entry.");
  }
  const url = new URL(ctx.request.url);
  const prefix = basePath ?? currentInstance().prefix;
  url.pathname = physicalPath(prefix, resolvePath(route.pattern, ctx.params ?? {}));
  const data = serializeRouteFrames(result.syncData, []);
  return {
    cachedAt: Date.now(),
    html: shell,
    state: {
      buildId,
      data,
      headers: {},
      path: url.pathname + url.search,
      postponed: output.postponed,
      prefix,
      queries: JSON.stringify(toCrossJSON(prepared.queries.sentReads())),
      version: 1,
    },
    tags: [...(route.tags ?? []), ...queryTagsFromData(result.syncData)],
  };
}

/** An unreadable stored state only costs the browser its own GETs. */
export function restoreStoredReads(store: QueryStore, stored: string): void {
  try {
    const reads: unknown = fromCrossJSON(JSON.parse(stored), {});
    if (Array.isArray(reads)) {
      store.restoreSent(
        reads.filter(
          (read): read is SentRead =>
            typeof read === "object" && read !== null && typeof read.url === "string"
        )
      );
    }
  } catch {
    // Restore nothing: the browser fetches these reads itself.
  }
}

export async function resumePprDocument(
  route: ResolvedRoute,
  ctx: Context,
  root: RootLayout,
  artifact: Pick<PprArtifact, "html" | "state">,
  searchRoutes: SearchRouteMetadata[] | undefined
): Promise<Response> {
  const publicResult = await pprPublicResult(artifact.state);
  const actual = route.routeChain.some((entry) => entry.requestLoader)
    ? await withRequestLoaderData(route, ctx, publicResult)
    : publicResult;
  const prepared = await prepareRender(
    route,
    ctx,
    root,
    artifact.state.prefix,
    false,
    actual,
    searchRoutes
  );
  if (prepared instanceof Response) {
    return prepared;
  }
  if (artifact.state.queries !== undefined) {
    restoreStoredReads(prepared.queries, artifact.state.queries);
  }
  const nonce = artifact.html === "" ? useRequestCspNonce(ctx.request) : undefined;
  const tree = withDocumentState(
    prepared.element,
    prepared.assets,
    prepared.headData,
    undefined,
    prepared.queries,
    nonce
  );
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  (async () => {
    await writer.write(encoder.encode(artifact.html));
    if (artifact.state.postponed !== null) {
      const stream = await resume(tree, structuredClone(artifact.state.postponed), {
        nonce,
        onError: (error) => {
          getLogger().error(error instanceof Error ? error : new Error(String(error)));
          return computeErrorDigest(error);
        },
        signal: ctx.request.signal,
      });
      reader = stream.getReader();
      const end = encoder.encode(DOCUMENT_END);
      let tail = new Uint8Array();
      for await (const value of reactFlushes(reader)) {
        // Between React flushes: after the held tail of the previous one, before this one.
        const handoffs = buildQueryHandoffBlock(prepared.queries);
        if (handoffs !== "") {
          await writer.write(tail);
          await writer.write(encoder.encode(handoffs));
          tail = new Uint8Array();
        }
        const bytes = new Uint8Array(tail.length + value.length);
        bytes.set(tail);
        bytes.set(value, tail.length);
        const split = Math.max(0, bytes.length - end.length);
        // Hold only the document suffix as bytes, without splitting UTF-16 surrogate pairs.
        await writer.write(bytes.subarray(0, split));
        tail = bytes.slice(split);
      }
      if (tail.length !== end.length || !tail.every((byte, index) => byte === end[index])) {
        await writer.write(tail);
      }
      reader.releaseLock();
      reader = undefined;
    }
    await writeDeferredSsrChunks(writer, encoder, actual.deferredPromises ?? {}, true, nonce);
    await writer.write(encoder.encode(DOCUMENT_END));
    await writer.close();
  })().catch((error: unknown) => Promise.allSettled([reader?.cancel(error), writer.abort(error)]));
  return new Response(readable, {
    headers: {
      ...actual.headers,
      "cache-control": "private, no-store",
      "content-type": "text/html; charset=utf-8",
    },
    status: prepared.status,
  });
}
