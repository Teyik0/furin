import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from "bun:test";
import { resolve } from "node:path";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import type { AnyElysia } from "elysia";
import {
  defineRootRoute,
  defineRoute,
  HeadContent,
  notFound,
  Scripts,
} from "../../../src/furin.ts";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { waitForPendingISRRevalidations } from "../../../src/server/cache/isr.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { runProcess } from "../../support/process.ts";
import { mountProductionApp } from "../../support/production-app.ts";

(globalThis as typeof globalThis & { __FURIN_SKIP_DOM_RESET?: boolean }).__FURIN_SKIP_DOM_RESET =
  true;

const originalDevMode = IS_DEV;
const exporter = new InMemorySpanExporter();
const contextManager = new AsyncLocalStorageContextManager();

const root = defineRootRoute()
  .config({ mode: "ssr" })
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  ));

interface SpanNode {
  attributes?: ReadableSpan["attributes"];
  children: SpanNode[];
  name: string;
}

/** The finished spans under `parent`, children sorted by name. */
function spanTree(span: ReadableSpan, spans: readonly ReadableSpan[]): SpanNode {
  const children = spans
    .filter((child) => child.parentSpanContext?.spanId === span.spanContext().spanId)
    .map((child) => spanTree(child, spans))
    .sort((left, right) => left.name.localeCompare(right.name));
  return { children, name: span.name };
}

/** Handles one request inside a server span, as `@elysia/opentelemetry` does. */
async function tracedRequest(app: AnyElysia, path: string): Promise<SpanNode> {
  const tracer = trace.getTracer("test");
  const requestSpan = tracer.startSpan(`GET ${path}`);
  await context.with(trace.setSpan(context.active(), requestSpan), async () => {
    const response = await app.handle(new Request(`http://localhost${path}`));
    await response.text();
  });
  requestSpan.end();
  const spans = exporter.getFinishedSpans();
  return spanTree(requestSpan as unknown as ReadableSpan, spans);
}

beforeAll(() => {
  __setDevMode(false);
  context.setGlobalContextManager(contextManager.enable());
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  );
});

afterEach(() => {
  setSystemTime();
  exporter.reset();
  __resetCacheState();
  __resetCompileContext();
});

afterAll(() => {
  __setDevMode(originalDevMode);
  trace.disable();
  context.disable();
});

test("an SSR request nests the document render and each loader under the request span", async () => {
  const layout = defineRoute("/tracing/dash")
    .config({ mode: "ssr" })
    .loader(() => ({ section: "Dashboard" }))
    .layout(({ children }) => <section>{children}</section>);
  const page = defineRoute("/tracing/dash/home")
    .config({ mode: "ssr" })
    .loader(() => ({ greeting: "hello" }))
    .page(({ greeting }) => <p>{greeting}</p>);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ layout: { route: layout, segment: "dash" }, pattern: "/home", route: page }],
    root,
  });

  expect(await tracedRequest(app, "/home")).toEqual({
    children: [
      {
        children: [
          { children: [], name: "furin.loader layout:0" },
          { children: [], name: "furin.loader page" },
        ],
        name: "furin.render /home",
      },
    ],
    name: "GET /home",
  });
});

function finishedSpan(name: string): ReadableSpan {
  const span = exporter.getFinishedSpans().find((candidate) => candidate.name === name);
  if (span === undefined) {
    throw new Error(`[test] no finished span named ${name}`);
  }
  return span;
}

test("a failing loader records its error on its span and still renders the error page", async () => {
  const failure = new TypeError("inventory service down");
  const page = defineRoute("/tracing/failing")
    .config({ mode: "ssr" })
    .loader(() => {
      throw failure;
    })
    .page(() => <p>never</p>);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/failing", route: page }],
    root,
  });

  const response = await app.handle(new Request("http://localhost/failing"));
  await response.text();

  expect(response.status).toBe(500);
  const loader = finishedSpan("furin.loader page");
  expect(loader.status).toEqual({ code: SpanStatusCode.ERROR, message: "inventory service down" });
  expect(loader.attributes).toEqual({
    "error.type": "TypeError",
    "furin.loader": "page",
    "furin.route": "/failing",
  });
  expect(loader.events.map((event) => event.attributes?.["exception.message"])).toEqual([
    "inventory service down",
  ]);
});

test("redirect() and notFound() in a loader end its span without an error", async () => {
  const redirecting = defineRoute("/tracing/private")
    .config({ mode: "ssr" })
    .loader(({ redirect }) => {
      throw redirect("/login");
    })
    .page(() => <p>never</p>);
  const missing = defineRoute("/tracing/missing")
    .config({ mode: "ssr" })
    .loader(() => notFound())
    .page(() => <p>never</p>);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [
      { pattern: "/private", route: redirecting },
      { pattern: "/missing", route: missing },
    ],
    root,
  });

  const redirectResponse = await app.handle(new Request("http://localhost/private"));
  const notFoundResponse = await app.handle(new Request("http://localhost/missing"));
  await notFoundResponse.text();

  expect(redirectResponse.status).toBe(302);
  expect(notFoundResponse.status).toBe(404);
  const loaders = exporter.getFinishedSpans().filter((span) => span.name === "furin.loader page");
  expect(loaders.map((span) => [span.attributes["furin.route"], span.status, span.events])).toEqual(
    [
      ["/private", { code: SpanStatusCode.UNSET }, []],
      ["/missing", { code: SpanStatusCode.UNSET }, []],
    ]
  );
});

function withAttributes(node: SpanNode, spans: readonly ReadableSpan[]): SpanNode {
  const span = spans.find((candidate) => candidate.name === node.name);
  return {
    attributes: span?.attributes,
    children: node.children.map((child) => withAttributes(child, spans)),
    name: node.name,
  };
}

test("an ISR miss renders under the request span and the next request is a page-cache hit", async () => {
  const page = defineRoute("/tracing/catalog")
    .config({ mode: "isr", revalidate: 60 })
    .loader(() => ({ items: 3 }))
    .page(({ items }) => <p>{items}</p>);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/catalog", route: page }],
    root,
  });

  const miss = await tracedRequest(app, "/catalog");
  expect(withAttributes(miss, exporter.getFinishedSpans())).toEqual({
    attributes: {},
    children: [
      {
        attributes: { "furin.cache": "miss", "furin.mode": "isr", "furin.route": "/catalog" },
        children: [],
        name: "furin.page_cache.read /catalog",
      },
      {
        attributes: { "furin.mode": "isr", "furin.route": "/catalog" },
        children: [
          {
            attributes: { "furin.loader": "page", "furin.route": "/catalog" },
            children: [],
            name: "furin.loader page",
          },
        ],
        name: "furin.render /catalog",
      },
    ],
    name: "GET /catalog",
  });
  exporter.reset();

  const hit = await tracedRequest(app, "/catalog");
  expect(withAttributes(hit, exporter.getFinishedSpans())).toEqual({
    attributes: {},
    children: [
      {
        attributes: { "furin.cache": "hit", "furin.mode": "isr", "furin.route": "/catalog" },
        children: [],
        name: "furin.page_cache.read /catalog",
      },
    ],
    name: "GET /catalog",
  });
});

test("a stale ISR hit regenerates the page in its own trace, linked to the request that triggered it", async () => {
  const page = defineRoute("/tracing/news")
    .config({ mode: "isr", revalidate: 1 })
    .loader(() => ({ headline: "fresh" }))
    .page(({ headline }) => <p>{headline}</p>);
  const { app } = await mountProductionApp({
    buildId: "test",
    pages: [{ pattern: "/news", route: page }],
    root,
  });
  await tracedRequest(app, "/news");
  exporter.reset();
  setSystemTime(Date.now() + 2000);

  const stale = await tracedRequest(app, "/news");
  await waitForPendingISRRevalidations();

  expect(withAttributes(stale, exporter.getFinishedSpans()).children).toEqual([
    {
      attributes: { "furin.cache": "stale", "furin.mode": "isr", "furin.route": "/news" },
      children: [],
      name: "furin.page_cache.read /news",
    },
  ]);
  const regeneration = finishedSpan("furin.isr.revalidate /news");
  const read = finishedSpan("furin.page_cache.read /news");
  expect(regeneration.parentSpanContext).toBeUndefined();
  expect(regeneration.attributes).toEqual({ "furin.mode": "isr", "furin.route": "/news" });
  expect(regeneration.links.map(({ context: { spanId, traceId } }) => [traceId, spanId])).toEqual([
    [read.spanContext().traceId, read.parentSpanContext?.spanId ?? "request span"],
  ]);
  expect(spanTree(regeneration, exporter.getFinishedSpans())).toEqual({
    children: [
      {
        children: [{ children: [], name: "furin.loader page" }],
        name: "furin.render /news",
      },
    ],
    name: "furin.isr.revalidate /news",
  });
});

test("without @opentelemetry/api installed a page with loaders renders unchanged", async () => {
  const result = await runProcess(
    ["bun", resolve(import.meta.dir, "without-opentelemetry.scenario.tsx")],
    { cwd: import.meta.dir, timeoutMs: 10_000 }
  );

  expect(result.stdout.trim().split("\n").slice(0, 2)).toEqual([
    "@opentelemetry/api missing",
    "200 true",
  ]);
});
