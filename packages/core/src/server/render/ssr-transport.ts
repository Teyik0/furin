import { toCrossJSON } from "seroval";
import type { RuntimeData } from "../../client/internal/runtime-types.ts";
import { isJsonObject } from "../../shared/compact-json.ts";
import { serializeRouteFrames } from "../../shared/route-frame.ts";
import { relayDeferredQueries } from "../sync/query-context.ts";
import {
  buildDeferredResolution,
  buildDeferredScript,
  buildRouteFrameCloseScript,
  buildRouteFramePushScript,
  buildRouteFrameStreamScript,
  buildRouteFrameTemplate,
} from "./assemble.ts";
import { serializeDeferredRejection } from "./loader-errors.ts";
import { serializeDeferredRouteFrame } from "./route-frame-transport.ts";
import { safeJson } from "./shell.ts";

interface SsrTransportScripts {
  deferredSetupScript: string;
  runtimeScripts: string;
  usesRouteFrames: boolean;
}

export function injectAfterEntry(
  html: string,
  injection: string,
  fallbackIndex: number,
  hasEntryModule: boolean
): string | undefined {
  const entryMarkerIndex = html.indexOf('data-furin-entry=""');
  if (entryMarkerIndex === -1) {
    if (hasEntryModule) {
      return;
    }
    return html.slice(0, fallbackIndex) + injection + html.slice(fallbackIndex);
  }
  const entryEndIndex = html.indexOf("</script>", entryMarkerIndex);
  if (entryEndIndex === -1) {
    return;
  }
  const insertionIndex = entryEndIndex + "</script>".length;
  return html.slice(0, insertionIndex) + injection + html.slice(insertionIndex);
}

export const DOCUMENT_END = "</body></html>";
const DOCUMENT_END_BYTES = new TextEncoder().encode(DOCUMENT_END);
const SCRIPT_CLOSE = "</script>";

/** What a deferred chunk is written through. */
type ChunkWriter = Pick<WritableStreamDefaultWriter<Uint8Array>, "write">;

/**
 * Passes a React document stream through as bytes while holding back its last
 * bytes, so the caller can write deferred chunks before `</body></html>`.
 */
export function holdDocumentEnd(writer: WritableStreamDefaultWriter<Uint8Array>): {
  /** Writes the held bytes unless they are the document end; resolves with the end to write last. */
  finish: () => Promise<string>;
  /**
   * Writes a chunk of the caller's after everything React wrote and before a
   * held document end. A `renderToReadableStream` read ends where a React
   * flush ends (Bun hands a direct stream's bytes over on `flush()` only), so
   * that point is between two elements.
   */
  insert: (chunk: Uint8Array) => Promise<void>;
  write: (chunk: Uint8Array) => Promise<void>;
} {
  let held = new Uint8Array();
  const holdsDocumentEnd = () =>
    held.length === DOCUMENT_END_BYTES.length &&
    held.every((byte, index) => byte === DOCUMENT_END_BYTES[index]);
  // Every method updates `held` and queues its writes before it first awaits:
  // a React chunk and a deferred chunk then never interleave.
  const release = (): Promise<void> => {
    if (held.length === 0 || holdsDocumentEnd()) {
      return Promise.resolve();
    }
    const tail = held;
    held = new Uint8Array();
    return writer.write(tail);
  };
  return {
    async finish() {
      await release();
      return holdsDocumentEnd() ? DOCUMENT_END : "";
    },
    async insert(chunk) {
      await Promise.all([release(), writer.write(chunk)]);
    },
    async write(chunk) {
      const bytes = new Uint8Array(held.length + chunk.length);
      bytes.set(held);
      bytes.set(chunk, held.length);
      const split = Math.max(0, bytes.length - DOCUMENT_END_BYTES.length);
      held = bytes.slice(split);
      if (split > 0) {
        await writer.write(bytes.subarray(0, split));
      }
    },
  };
}

/**
 * Byte offset just after the hydration entry script (or, without an entry
 * module, after the `<Scripts />` marker), once the shell holds it.
 */
function shellEnd(shell: Buffer, hasEntryModule: boolean): number | undefined {
  const scriptsMarker = shell.indexOf('data-furin-scripts=""');
  const scriptsEnd = scriptsMarker === -1 ? -1 : shell.indexOf(SCRIPT_CLOSE, scriptsMarker);
  if (scriptsEnd === -1) {
    return;
  }
  const entryMarker = shell.indexOf('data-furin-entry=""');
  const entryEnd = entryMarker === -1 ? -1 : shell.indexOf(SCRIPT_CLOSE, entryMarker);
  if (entryEnd !== -1) {
    return entryEnd + SCRIPT_CLOSE.length;
  }
  return hasEntryModule || entryMarker !== -1 ? undefined : scriptsEnd + SCRIPT_CLOSE.length;
}

/**
 * React writes each flush synchronously, in chunks that can end inside a tag. Chunks read before
 * the next macrotask belong to one flush, which ends between elements: a safe place to insert.
 */
export async function* reactFlushes(
  reader: ReadableStreamDefaultReader<Uint8Array>
): AsyncGenerator<Uint8Array> {
  let next = reader.read();
  for (;;) {
    // biome-ignore lint/performance/noAwaitInLoops: ReadableStream chunks must be consumed in order.
    const first = await next;
    if (first.done) {
      return;
    }
    const chunks = [first.value];
    let done = false;
    for (;;) {
      next = reader.read();
      const flushEnd = Promise.withResolvers<undefined>();
      const timer = setTimeout(() => flushEnd.resolve(undefined), 0);
      // biome-ignore lint/performance/noAwaitInLoops: chunks of one flush arrive in order.
      const read = await Promise.race([next, flushEnd.promise]);
      clearTimeout(timer);
      if (read === undefined) {
        break;
      }
      if (read.done) {
        done = true;
        break;
      }
      chunks.push(read.value);
    }
    const flush = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      flush.set(chunk, offset);
      offset += chunk.length;
    }
    yield flush;
    if (done) {
      return;
    }
  }
}

export async function pipeDocumentStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  writer: WritableStreamDefaultWriter<Uint8Array>,
  enc: TextEncoder,
  beforeEntry: string,
  hasEntryModule: boolean,
  beforeBodyClose: (body: ChunkWriter) => Promise<void>,
  /** Written before each React flush: the reads its markup consumed while React rendered it. */
  handoffScript: () => string
): Promise<void> {
  const body = holdDocumentEnd(writer);
  let shell = Buffer.alloc(0);
  let shellHandoffs = "";
  let deferredWrites: Promise<void> | undefined;
  for await (const flush of reactFlushes(reader)) {
    if (deferredWrites !== undefined) {
      const handoff = handoffScript();
      if (handoff !== "") {
        await body.insert(enc.encode(handoff));
      }
      await body.write(flush);
      continue;
    }
    shell = Buffer.concat([shell, flush]);
    shellHandoffs += handoffScript();
    const end = shellEnd(shell, hasEntryModule);
    if (end === undefined) {
      continue;
    }
    await writer.write(shell.subarray(0, end));
    await writer.write(enc.encode(beforeEntry + shellHandoffs));
    deferredWrites = beforeBodyClose({ write: body.insert });
    deferredWrites.catch(() => undefined);
    await body.write(shell.subarray(end));
  }
  if (deferredWrites === undefined) {
    await body.write(shell);
    const documentEnd = await body.finish();
    await writer.write(enc.encode(beforeEntry + shellHandoffs + handoffScript()));
    await beforeBodyClose(writer);
    await writer.write(enc.encode(documentEnd));
    return;
  }
  const documentEnd = await body.finish();
  await deferredWrites;
  await writer.write(enc.encode(documentEnd));
}

export function buildSsrTransportScripts(
  dataPayload: RuntimeData,
  deferredKeys: string[],
  hasDeferred: boolean,
  shellErrored: boolean,
  nonce?: string,
  jsonCompatible?: boolean
): SsrTransportScripts {
  const usesRouteFrames =
    !shellErrored && (hasDeferred || !(jsonCompatible ?? isJsonObject(dataPayload)));
  const deferredSetupScript =
    hasDeferred && !usesRouteFrames ? buildDeferredScript(deferredKeys, nonce) : "";
  const dataScript = usesRouteFrames
    ? buildRouteFrameTemplate(
        serializeRouteFrames(dataPayload, hasDeferred ? deferredKeys : undefined)
      )
    : `<script id="__FURIN_DATA__" type="application/json">${safeJson(dataPayload)}</script>`;
  const routeFrameStreamScript =
    hasDeferred && usesRouteFrames ? buildRouteFrameStreamScript(nonce) : "";

  return {
    deferredSetupScript,
    runtimeScripts: `${routeFrameStreamScript}${dataScript}`,
    usesRouteFrames,
  };
}

async function writeDeferredSsrChunk(
  writer: ChunkWriter,
  enc: TextEncoder,
  key: string,
  promise: Promise<unknown>,
  index: number,
  usesRouteFrames: boolean,
  nonce?: string
): Promise<void> {
  if (usesRouteFrames) {
    const frames = await serializeDeferredRouteFrame(key, promise, `defer-${index}`);
    await writer.write(enc.encode(buildRouteFramePushScript(frames, nonce)));
    return;
  }

  try {
    const resolvedValue = await promise;
    const chunk = toCrossJSON(resolvedValue);
    await writer.write(enc.encode(buildDeferredResolution(key, chunk, "resolve", nonce)));
  } catch (err) {
    const normalized = await serializeDeferredRejection(err);
    const chunk = toCrossJSON(normalized);
    await writer.write(enc.encode(buildDeferredResolution(key, chunk, "reject", nonce)));
  }
}

export async function writeDeferredSsrChunks(
  writer: ChunkWriter,
  enc: TextEncoder,
  deferredPromises: Record<string, Promise<unknown>>,
  usesRouteFrames: boolean,
  nonce?: string,
  signal?: AbortSignal
): Promise<void> {
  await Promise.all(
    Object.entries(deferredPromises).map(([key, promise], index) =>
      writeDeferredSsrChunk(
        writer,
        enc,
        key,
        waitForDeferred(promise, signal),
        index,
        usesRouteFrames,
        nonce
      )
    )
  );
  if (usesRouteFrames) {
    await writer.write(enc.encode(buildRouteFrameCloseScript(nonce)));
  }
}

function waitForDeferred(
  promise: Promise<unknown>,
  signal: AbortSignal | undefined
): Promise<unknown> {
  if (signal === undefined) {
    return promise;
  }
  const relay = new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
  });
  relayDeferredQueries(relay, promise);
  return relay;
}
