/// <reference lib="dom" />
import "../../setup/global.ts";
import { Database } from "bun:sqlite";
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { treaty } from "@elysia/eden";
import { Elysia } from "elysia";
import { act } from "react";
import type { ClientRoute } from "../../../src/client/router/index.ts";
import { furinSync as furinSyncClient, useQuery } from "../../../src/client.ts";
import { defineRootRoute, defineRoute } from "../../../src/furin.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import type { FurinRemoteSyncOptions } from "../../../src/server/sync/config.ts";
import { furinSync, furinSyncStream } from "../../../src/server/sync/index.ts";
import { migrateSqliteSync, sqliteSyncAdapter } from "../../../src/server/sync/sqlite/index.ts";
import { closeSyncCursorStates } from "../../../src/server/sync/stream.ts";
import { installDom, uninstallDom, waitForDom } from "../../support/dom.ts";
import { FetchEventSource } from "../../support/event-source.ts";
import { mountProductionApp } from "../../support/production-app.ts";
import { loadInitialMatch, renderRouter } from "../../support/router.ts";

const RUNTIME_KEY = Symbol.for("furin.browser-events.runtime");
const INDEX_PATTERN = /^\/$/;
const APP_ORIGIN = "http://localhost:3000";
const nativeFetch = globalThis.fetch;
// happy-dom replaces AbortController; Bun's Request only accepts native signals.
const NativeAbortController = globalThis.AbortController;
const previousDevMode = IS_DEV;
__setDevMode(false);
afterAll(() => {
  __resetCompileContext();
  __setDevMode(previousDevMode);
});

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) {
    // biome-ignore lint/performance/noAwaitInLoops: the browser closes before its servers.
    await close();
  }
  // Each test mounts its own app: on Windows furin() resolves the virtual
  // pagesDir to a drive path, so only a sole registered context matches it.
  __resetCompileContext();
});

/** The API: it alone owns the database, the journal and the session cookie. */
function startApi() {
  const directory = mkdtempSync(join(tmpdir(), "furin-remote-sync-"));
  const database = new Database(join(directory, "sync.db"));
  migrateSqliteSync(database);
  const sync = {
    adapter: sqliteSyncAdapter({ database, namespace: "remote" }),
    principal: ({ request }: { request: Request }) =>
      request.headers.get("cookie") === "session=alice" ? "alice" : "",
    secret: "remote-sync-test-secret-0123456789abcdef",
  };
  let count = 0;
  const requests: string[] = [];
  const routes = new Elysia()
    .use(furinSync(sync))
    .use(furinSyncStream(sync))
    .onRequest(({ request }) => {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}${url.search}`);
    })
    .get("/count", () => ({ count }))
    .post("/count", () => {
      count += 1;
      return { count };
    });
  const server = routes.listen({ hostname: "127.0.0.1", port: 0 });
  cleanup.push(async () => {
    await server.stop(true);
    await closeSyncCursorStates();
    database.close();
    rmSync(directory, { force: true, recursive: true });
  });
  const url = server.server?.url.origin;
  if (!url) {
    throw new Error("Expected a listening API");
  }
  /** A write that never passes through the tab: an MCP client, a webhook, another admin. */
  const writeElsewhere = () =>
    nativeFetch(`${url}/count`, { method: "POST", headers: { cookie: "session=alice" } });
  return { requests, routes, url, writeElsewhere };
}

const rootRoute = defineRootRoute()
  .config({ mode: "ssr" })
  .layout(({ children }) => <>{children}</>);

/**
 * The Furin app, without adapter or database, behind the browser's "network":
 * its own routes, and a proxy relaying `/api/*` to the API with `/api` removed.
 */
async function startDashboard(
  apiUrl: string,
  sync: FurinRemoteSyncOptions,
  cookie: string | undefined
) {
  const page = defineRoute("/")
    .config({ mode: "ssr" })
    .page(() => <main>dashboard</main>);
  const { app } = await mountProductionApp({
    buildId: crypto.randomUUID(),
    pages: [{ pattern: "/", route: page }],
    root: rootRoute,
    sync,
  });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const abort = new NativeAbortController();
    init?.signal?.addEventListener("abort", () => abort.abort(), { once: true });
    const request = new Request(input, { ...init, signal: abort.signal });
    const url = new URL(request.url);
    if (url.origin !== APP_ORIGIN) {
      return nativeFetch(request);
    }
    const headers = new Headers(request.headers);
    if (cookie) {
      headers.set("cookie", cookie);
    }
    if (url.pathname.startsWith("/api/")) {
      return nativeFetch(`${apiUrl}${url.pathname.slice(4)}${url.search}`, {
        headers,
        method: request.method,
        signal: request.signal,
      });
    }
    return app.handle(new Request(request, { headers }));
  }) as typeof fetch;
  cleanup.push(() => {
    globalThis.fetch = nativeFetch;
  });
}

/** Loads the app's browser runtime the way its page does, from `/_furin/events/client.js`. */
async function openBrowser() {
  installDom();
  FetchEventSource.instances.length = 0;
  window.EventSource = FetchEventSource as unknown as typeof EventSource;
  const moduleUrl = `${APP_ORIGIN}/_furin/events/client.js`;
  const source = await (await fetch(moduleUrl)).text();
  new Function("window", source.replace("import.meta.url", JSON.stringify(moduleUrl)))(window);
  cleanup.push(async () => {
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    Reflect.deleteProperty(window, "EventSource");
    await uninstallDom();
  });
  return window as typeof window & {
    [RUNTIME_KEY]: { subscribeStatus: (listener: (status: string) => void) => () => void };
  };
}

async function renderCounter(api: ReturnType<typeof startApi>, syncUrl: string) {
  const client = treaty<typeof api.routes>(`${APP_ORIGIN}/api`).use(furinSyncClient);
  function Counter() {
    return <main>{`count:${useQuery(client.count.get.live()).data?.count}`}</main>;
  }
  const route: ClientRoute = {
    load: async () => ({
      default: { _route: { __type: "FURIN_ROUTE" } as never, component: Counter },
    }),
    pattern: "/",
    regex: INDEX_PATTERN,
  };
  const rendered = await renderRouter({
    basePath: "",
    initialData: {},
    initialMatch: await loadInitialMatch(route),
    routes: [route],
    syncPath: undefined,
    syncUrl,
    wrap: undefined,
  });
  cleanup.push(rendered.cleanup);
  return rendered.container;
}

test("a write on the API refreshes a live query in the app's browser, with no adapter in the app", async () => {
  const api = startApi();
  await startDashboard(api.url, { remote: "/api/_furin/sync" }, "session=alice");
  await openBrowser();
  const container = await renderCounter(api, "/api/_furin/sync");
  await waitForDom(() => container.textContent === "count:0", { timeoutMs: 3000 });
  await waitForDom(() => FetchEventSource.instances[0]?.readyState === FetchEventSource.OPEN, {
    timeoutMs: 3000,
  });
  expect(FetchEventSource.instances[0]?.url).toBe(`${APP_ORIGIN}/api/_furin/sync/events`);

  await act(async () => {
    await api.writeElsewhere();
  });
  await waitForDom(() => container.textContent === "count:1", { timeoutMs: 3000 });
  expect(api.requests).toContain("GET /_furin/sync/events");
});

test("after a network cut the browser resumes the API journal from its cursor", async () => {
  const api = startApi();
  await startDashboard(api.url, { remote: "/api/_furin/sync" }, "session=alice");
  await openBrowser();
  const container = await renderCounter(api, "/api/_furin/sync");
  await waitForDom(() => FetchEventSource.instances[0]?.readyState === FetchEventSource.OPEN, {
    timeoutMs: 3000,
  });
  await act(async () => {
    await api.writeElsewhere();
  });
  await waitForDom(() => container.textContent === "count:1", { timeoutMs: 3000 });

  await act(async () => {
    FetchEventSource.instances[0]?.drop();
    await api.writeElsewhere();
  });
  await waitForDom(() => container.textContent === "count:2", { timeoutMs: 3000 });
  expect(FetchEventSource.instances).toHaveLength(2);
  // The missed write is read from the journal after the last cursor, not from scratch.
  expect(api.requests).toContain("GET /_furin/sync/changes?after=1");
});

test("a signed-out browser gets 401 and stops instead of reconnecting", async () => {
  const api = startApi();
  await startDashboard(api.url, { remote: "/api/_furin/sync" }, undefined);
  const browser = await openBrowser();
  const statuses: string[] = [];
  browser[RUNTIME_KEY].subscribeStatus((status) => statuses.push(status));
  await renderCounter(api, "/api/_furin/sync");
  await waitForDom(() => statuses.at(-1) === "unauthorized", { timeoutMs: 3000 });
  await Bun.sleep(1500);

  expect(statuses.at(-1)).toBe("unauthorized");
  expect(FetchEventSource.instances).toHaveLength(0);
  expect(api.requests.filter((request) => request === "HEAD /_furin/sync/events")).toHaveLength(1);
  expect(api.requests).not.toContain("GET /_furin/sync/events");
});

test("the poll transport refreshes live queries from the journal without a stream", async () => {
  const api = startApi();
  await startDashboard(
    api.url,
    { interval: 1000, remote: "/api/_furin/sync", transport: "poll" },
    "session=alice"
  );
  await openBrowser();
  const container = await renderCounter(api, "/api/_furin/sync");
  await waitForDom(() => container.textContent === "count:0", { timeoutMs: 3000 });
  await act(async () => {
    await api.writeElsewhere();
  });
  await waitForDom(() => container.textContent === "count:1", { timeoutMs: 3000 });

  expect(FetchEventSource.instances).toHaveLength(0);
  expect(api.requests.some((request) => request.includes("/_furin/sync/events"))).toBe(false);
});
