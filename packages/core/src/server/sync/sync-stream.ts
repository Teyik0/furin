import { type Context, Elysia } from "elysia";
import {
  createSyncEventStreamHandler,
  syncAuthenticationResponse,
} from "../browser-events/sync-events.ts";
import { IS_DEV } from "../runtime-env.ts";
import { isRequestOrigin } from "../security/request-origin.ts";
import { type FurinSyncOptions, SYNC_DEFAULT_PATH } from "./config.ts";
import { prepareSyncRuntime } from "./runtime.ts";
import { createRuntimeSyncChangesPlugin } from "./stream.ts";

export interface FurinSyncStreamOptions {
  /**
   * Origins of Furin apps that open this stream with an absolute URL, e.g.
   * `["https://dashboard.example.com"]`. They read every sync response with
   * credentials. Other cross-origin requests are refused; same-origin pages and
   * same-origin proxies need no entry.
   */
  origins?: readonly string[];
}

/**
 * Serves Sync to Furin apps that hold no adapter (`furin({ sync: { remote } })`):
 * `HEAD|GET <sync.path>/events` streams cursors over SSE and `GET <sync.path>/changes`
 * pages the journal, both for the principal resolved by `sync.principal`.
 */
export function furinSyncStream(sync: FurinSyncOptions, options?: FurinSyncStreamOptions) {
  const path = sync.path ?? SYNC_DEFAULT_PATH;
  const development = IS_DEV;
  const origins = new Set(options?.origins);
  prepareSyncRuntime(sync, development);
  const stream = createSyncEventStreamHandler(sync, development);
  return new Elysia({ name: `furin-sync-stream-${path}` })
    .onBeforeHandle(({ request, set }) => {
      const origin = request.headers.get("origin");
      if (origin === null || isRequestOrigin(request, origin)) {
        return;
      }
      if (!origins.has(origin)) {
        return new Response("Forbidden", { status: 403 });
      }
      // Set before the handler so refusals (401) stay readable by the listed app.
      set.headers["access-control-allow-origin"] = origin;
      set.headers["access-control-allow-credentials"] = "true";
      set.headers["access-control-expose-headers"] = "x-furin-sync-session";
      set.headers.vary = "origin";
    })
    .head(`${path}/events`, (context) => syncAuthenticationResponse(sync, context as Context))
    .get(`${path}/events`, (context) => stream(context as Context))
    .use(createRuntimeSyncChangesPlugin(sync, development, undefined));
}
