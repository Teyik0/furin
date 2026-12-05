import type { Span, SpanContext, SpanOptions } from "@opentelemetry/api";
import { isNotFoundError } from "../shared/not-found.ts";
import { isHttpRedirect } from "./render/loader-errors.ts";

type OpenTelemetryApi = typeof import("@opentelemetry/api");

/** `@opentelemetry/api` is an optional peer: without it, spans cost one check. */
function loadOpenTelemetry(): OpenTelemetryApi | undefined {
  // A synchronous, catchable require keeps the peer optional, also in a bundled server.
  try {
    return require("@opentelemetry/api") as OpenTelemetryApi;
  } catch {
    // Not installed: tracing stays off.
  }
}

const api = loadOpenTelemetry();
const tracer = api?.trace.getTracer("@teyik0/furin");

// biome-ignore lint/style/useConsistentTypeDefinitions: OpenTelemetry's `Attributes` needs the implicit index signature only a type alias has.
export type FurinSpanAttributes = {
  "furin.cache"?: "hit" | "miss" | "stale";
  "furin.loader"?: string;
  "furin.mode"?: string;
  "furin.route": string;
};

/** `redirect()` and `notFound()` end a loader without failing its span. */
function isControlFlow(error: unknown): boolean {
  return isNotFoundError(error) || (error instanceof Response && isHttpRedirect(error));
}

/** Semantic-conventions `error.type`: the HTTP status of a thrown Response, else the error class. */
function errorType(error: unknown): string {
  if (error instanceof Response) {
    return String(error.status);
  }
  return error instanceof Error ? error.name : "_OTHER";
}

function recordFailure(span: Span, error: unknown): void {
  if (isControlFlow(error) || api === undefined) {
    return;
  }
  if (error instanceof Error) {
    span.recordException(error);
  }
  span.setAttribute("error.type", errorType(error));
  span.setStatus({
    code: api.SpanStatusCode.ERROR,
    message: error instanceof Error ? error.message : undefined,
  });
}

type Annotate = (attributes: Partial<FurinSpanAttributes>) => void;

function traced<T>(
  name: string,
  options: SpanOptions,
  run: (annotate: Annotate) => Promise<T>
): Promise<T> {
  if (tracer === undefined) {
    return run(() => undefined);
  }
  return tracer.startActiveSpan(name, options, async (span) => {
    try {
      return await run((more) => span.setAttributes(more));
    } catch (error) {
      recordFailure(span, error);
      throw error;
    } finally {
      span.end();
    }
  });
}

/**
 * Runs `run` in a span of the active tracer, a child of the active span
 * (the request span of `@elysia/opentelemetry`). `annotate` adds attributes
 * known only once the work has run, such as the cache outcome.
 */
export function withSpan<T>(
  name: string,
  attributes: FurinSpanAttributes,
  run: (annotate: Annotate) => Promise<T>
): Promise<T> {
  return traced(name, { attributes }, run);
}

/** The active span, for background work to link back to. */
export function activeSpanContext(): SpanContext | undefined {
  return api?.trace.getActiveSpan()?.spanContext();
}

/** Runs background work that outlives its request in a new trace, linked to `trigger`. */
export function withLinkedRootSpan<T>(
  name: string,
  attributes: FurinSpanAttributes,
  trigger: SpanContext | undefined,
  run: () => Promise<T>
): Promise<T> {
  return traced(
    name,
    { attributes, links: trigger === undefined ? [] : [{ context: trigger }], root: true },
    run
  );
}
