import { type AnyElysia, type Context, Elysia } from "elysia";
import { websocket } from "elysia/websocket";
import {
  type BrowserEventEndpoint,
  browserEventsClientSource,
} from "../../client/browser-events-runtime.ts";
import {
  BROWSER_EVENT_PROTOCOL_VERSION,
  type BrowserEventEnvelope,
} from "../../shared/browser-events.ts";
import { forbiddenDevelopmentRequest } from "../dev/request-security.ts";
import { isRequestOrigin } from "../security/request-origin.ts";
import type { FurinSyncOptions, RemoteSyncEndpoint } from "../sync/config.ts";
import { createSyncConnectionLifetime, verifiedSyncPrincipal } from "../sync/connection.ts";
import { prepareSyncRuntime } from "../sync/runtime.ts";
import { subscribeSyncCursor } from "../sync/stream.ts";
import { registerBrowserEventConnection, unregisterBrowserEventConnection } from "./shutdown.ts";
import {
  createConnectionCapacity,
  createSyncEventStreamHandler,
  HEARTBEAT_INTERVAL_MS,
  serialized,
  syncAuthenticationResponse,
} from "./sync-events.ts";
import type { BrowserEventSource, BrowserEventSubscription } from "./types.ts";

const CLIENT_PATH = "/_furin/events/client.js";
const SOCKET_PATH = "/_furin/events";
const SSE_CLIENT_SOURCE = browserEventsClientSource([{ sync: true, transport: "sse", url: null }]);

interface BrowserEventsPluginOptions {
  /** Mode of the runtime serving these events. */
  development: boolean;
  /** Sync served by a separate API; exclusive with `sync`. */
  remote?: RemoteSyncEndpoint;
  sources?: readonly BrowserEventSource[];
  sync?: FurinSyncOptions;
}

interface ConnectionState {
  close: () => void;
  closed: boolean;
  heartbeat: ReturnType<typeof setInterval>;
  release: () => void;
  server: Bun.Server<unknown>;
  subscriptions: BrowserEventSubscription[];
}

/** Who holds a connection: a verified principal, or the peer address without one. */
type BrowserEventPeer =
  | { key: string; sync: false }
  | { key: string; sync: true; context: Context };

function peerAddressKey(request: Request, server: Bun.Server<unknown> | null | undefined): string {
  return `address:${server?.requestIP(request)?.address ?? "unknown"}`;
}

function releaseConnection(state: ConnectionState): void {
  if (state.closed) {
    return;
  }
  state.closed = true;
  state.release();
  unregisterBrowserEventConnection(state.server, state.close);
  clearInterval(state.heartbeat);
  for (const subscription of state.subscriptions) {
    subscription.unsubscribe();
  }
  state.subscriptions.length = 0;
}

function forbiddenBrowserRequest(
  request: Request,
  server: Bun.Server<unknown> | null | undefined,
  development: boolean
): Response | undefined {
  if (development) {
    return forbiddenDevelopmentRequest(request, server ?? null);
  }
  const origin = request.headers.get("origin");
  if (origin !== null && !isRequestOrigin(request, origin)) {
    return new Response("Forbidden", { status: 403 });
  }
}

function remoteBrowserEventEndpoint(remote: RemoteSyncEndpoint): BrowserEventEndpoint {
  const url = `${remote.url}/events`;
  return remote.transport === "poll"
    ? { interval: remote.interval, sync: true, transport: "poll", url }
    : { sync: true, transport: "sse", url };
}

function clientModuleResponse(source: string): Response {
  return new Response(source, {
    headers: {
      "cache-control": "no-store",
      "content-type": "text/javascript; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Production app whose Sync is served by a separate API: it only ships the browser runtime. */
export function createRemoteSyncClientPlugin({
  development,
  remote,
}: {
  development: boolean;
  remote: RemoteSyncEndpoint;
}): AnyElysia {
  const source = browserEventsClientSource([remoteBrowserEventEndpoint(remote)]);
  return new Elysia({ name: "furin-browser-events-remote-sync" }).get(
    CLIENT_PATH,
    ({ request, server }) =>
      forbiddenBrowserRequest(request, server, development) ?? clientModuleResponse(source)
  );
}

export function createBrowserEventsPlugin(options: BrowserEventsPluginOptions): AnyElysia {
  const connections = new Map<string, ConnectionState>();
  const { development, remote, sources = [], sync } = options;
  const capacity = createConnectionCapacity(development);
  const peers = new WeakMap<Request, BrowserEventPeer>();
  if (sync) {
    prepareSyncRuntime(sync, development);
  }
  const clientSource = browserEventsClientSource([
    { sync: sync !== undefined, transport: "ws", url: null },
    ...(remote ? [remoteBrowserEventEndpoint(remote)] : []),
  ]);
  const authenticate = async (context: Context): Promise<Response> => {
    const forbidden = forbiddenBrowserRequest(context.request, context.server, development);
    if (forbidden) {
      return forbidden;
    }
    return new Response(null, {
      status:
        !sync || sources.length > 0 || (await verifiedSyncPrincipal(sync, context)) !== undefined
          ? 200
          : 401,
      headers: { "cache-control": "no-store" },
    });
  };
  return new Elysia({ name: "furin-browser-events" })
    .use(websocket())
    .get(CLIENT_PATH, ({ request, server }) => {
      const forbidden = forbiddenBrowserRequest(request, server, development);
      if (forbidden) {
        return forbidden;
      }
      return clientModuleResponse(clientSource);
    })
    .head(SOCKET_PATH, (context) => authenticate(context as Context))
    .ws(SOCKET_PATH, {
      async beforeHandle(context) {
        const { request, server } = context;
        const forbidden = forbiddenBrowserRequest(request, server, development);
        if (forbidden) {
          return forbidden;
        }
        const principal = sync && (await verifiedSyncPrincipal(sync, context as Context));
        // Development sources stay available to signed-out pages; their Sync cursor does not.
        if (sync && principal === undefined && sources.length === 0) {
          return new Response("Unauthorized", { status: 401 });
        }
        const peer: BrowserEventPeer = principal
          ? { key: `principal:${principal}`, sync: true, context: context as Context }
          : { key: peerAddressKey(request, server), sync: false };
        if (capacity.full(peer.key)) {
          return Response.json({ code: "FURIN_BROWSER_EVENTS_CAPACITY" }, { status: 503 });
        }
        peers.set(request, peer);
      },
      close(ws) {
        const state = connections.get(ws.id);
        if (!state) {
          return;
        }
        releaseConnection(state);
        connections.delete(ws.id);
      },
      message(ws) {
        ws.close(1008, "Furin browser events are server-to-client only");
      },
      async open(ws) {
        const peer = peers.get(ws.request);
        if (!peer) {
          ws.close(1008, "Furin browser events require an authorized upgrade");
          return;
        }
        if (capacity.full(peer.key)) {
          ws.close(1013, "Furin browser event capacity reached");
          return;
        }
        const send = (event: BrowserEventEnvelope): void => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(serialized(event));
          }
        };
        const state: ConnectionState = {
          close: () => ws.close(1001, "Server shutting down"),
          closed: false,
          heartbeat: setInterval(
            () => (ws as unknown as { ping: () => number }).ping(),
            HEARTBEAT_INTERVAL_MS
          ),
          release: capacity.acquire(peer.key),
          server: ws.server as Bun.Server<unknown>,
          subscriptions: [],
        };
        state.heartbeat.unref?.();
        connections.set(ws.id, state);
        registerBrowserEventConnection(state.server, state.close);
        const keep = (subscription: BrowserEventSubscription): void => {
          if (state.closed) {
            subscription.unsubscribe();
          } else {
            state.subscriptions.push(subscription);
          }
        };

        try {
          if (sync !== undefined && peer.sync) {
            const access = createSyncConnectionLifetime(sync, peer.context, () => {
              send({
                channel: "sync",
                data: { context: "changed" },
                version: BROWSER_EVENT_PROTOCOL_VERSION,
              });
              releaseConnection(state);
              connections.delete(ws.id);
              ws.close(4410, "Sync context changed");
            });
            keep({ unsubscribe: access.close });
            await access.acquire();
            if (state.closed) {
              return;
            }
            const subscription = await subscribeSyncCursor(sync, development, (cursor) =>
              send({
                channel: "sync",
                data: { cursor },
                version: BROWSER_EVENT_PROTOCOL_VERSION,
              })
            );
            keep(subscription);
          }
          const sourceSubscriptions = await Promise.allSettled(
            sources.map((source) => source.subscribe(send))
          );
          let sourceFailed = false;
          for (const result of sourceSubscriptions) {
            if (result.status === "fulfilled") {
              keep(result.value);
            } else {
              sourceFailed = true;
            }
          }
          if (sourceFailed) {
            throw new Error("Furin browser event source subscription failed");
          }
        } catch {
          releaseConnection(state);
          connections.delete(ws.id);
          ws.close(1011, "Furin browser event subscription failed");
        }
      },
    });
}

export function createSseBrowserEventsPlugin({
  development,
  sync,
}: {
  development: boolean;
  sync: FurinSyncOptions;
}): AnyElysia {
  prepareSyncRuntime(sync, development);
  const stream = createSyncEventStreamHandler(sync, development);
  return new Elysia({ name: "furin-browser-events-sse" })
    .head(SOCKET_PATH, (context) => {
      const forbidden = forbiddenBrowserRequest(context.request, context.server, development);
      return forbidden ?? syncAuthenticationResponse(sync, context as Context);
    })
    .get(CLIENT_PATH, ({ request, server }) => {
      const forbidden = forbiddenBrowserRequest(request, server, development);
      if (forbidden) {
        return forbidden;
      }
      return clientModuleResponse(SSE_CLIENT_SOURCE);
    })
    .get(SOCKET_PATH, (context) => {
      const forbidden = forbiddenBrowserRequest(context.request, context.server, development);
      return forbidden ?? stream(context as Context);
    });
}

export function browserEventsClientScript(basePath: string): string {
  return `<script data-furin-framework-module="" type="module" src="${basePath}${CLIENT_PATH}"></script>`;
}

export function injectBrowserEventsClient(html: string, basePath: string): string {
  const script = browserEventsClientScript(basePath);
  if (html.includes(script)) {
    return html;
  }
  return html.includes("</head>")
    ? html.replace("</head>", `${script}</head>`)
    : `${script}${html}`;
}
