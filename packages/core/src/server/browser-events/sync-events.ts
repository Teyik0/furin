import type { Context } from "elysia";
import {
  BROWSER_EVENT_PROTOCOL_VERSION,
  type BrowserEventEnvelope,
} from "../../shared/browser-events.ts";
import type { FurinSyncOptions } from "../sync/config.ts";
import { createSyncConnectionLifetime, verifiedSyncPrincipal } from "../sync/connection.ts";
import { subscribeSyncCursor } from "../sync/stream.ts";
import type { BrowserEventSubscription } from "./types.ts";

export const HEARTBEAT_INTERVAL_MS = 30_000;
/**
 * Under Bun.serve's default idleTimeout (10 s): every Bun hop (browser → app → API) resets a
 * stream silent that long, so each must see bytes before it.
 */
const SSE_HEARTBEAT_INTERVAL_MS = 5000;
const SSE_CONNECTION_LIFETIME_MS = 60_000;
const MAX_DEVELOPMENT_CONNECTIONS = 100;
const MAX_BROWSER_EVENT_CONNECTIONS_PER_PEER = 10;
const SSE_ENCODER = new TextEncoder();

/**
 * Bounds connections per peer so one client cannot take the whole capacity. Only the
 * development channel has a global bound: production serves every signed-in tab.
 */
export function createConnectionCapacity(development: boolean) {
  const peers = new Map<string, number>();
  let total = 0;
  return {
    full: (key: string): boolean =>
      (development && total >= MAX_DEVELOPMENT_CONNECTIONS) ||
      (peers.get(key) ?? 0) >= MAX_BROWSER_EVENT_CONNECTIONS_PER_PEER,
    acquire(key: string): () => void {
      total += 1;
      peers.set(key, (peers.get(key) ?? 0) + 1);
      let held = true;
      return () => {
        if (!held) {
          return;
        }
        held = false;
        total -= 1;
        const remaining = (peers.get(key) ?? 1) - 1;
        if (remaining === 0) {
          peers.delete(key);
        } else {
          peers.set(key, remaining);
        }
      };
    },
  };
}

export function serialized(event: BrowserEventEnvelope): string {
  return JSON.stringify(event);
}

/** HEAD: whether the request's principal may open the Sync event stream. */
export async function syncAuthenticationResponse(
  sync: FurinSyncOptions,
  context: Context
): Promise<Response> {
  return new Response(null, {
    status: (await verifiedSyncPrincipal(sync, context)) === undefined ? 401 : 200,
    headers: { "cache-control": "no-store" },
  });
}

/** An SSE stream of Sync cursors for the request's principal, bounded per principal. */
export function createSyncEventStreamHandler(
  sync: FurinSyncOptions,
  development: boolean
): (context: Context) => Promise<Response> {
  const capacity = createConnectionCapacity(development);
  return async (context) => {
    const { request } = context;
    const principal = await verifiedSyncPrincipal(sync, context);
    if (principal === undefined) {
      return new Response("Unauthorized", { status: 401 });
    }
    const key = `principal:${principal}`;
    if (capacity.full(key)) {
      return new Response("retry: 5000\n\n", {
        headers: {
          "cache-control": "no-cache, no-transform",
          "content-type": "text/event-stream; charset=utf-8",
        },
      });
    }
    let release = (): void => undefined;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        release();
      },
      start(controller) {
        let closed = false;
        let subscription: BrowserEventSubscription | undefined;
        let lifetime: ReturnType<typeof setTimeout> | undefined;
        let access: ReturnType<typeof createSyncConnectionLifetime> | undefined;
        const send = (event: BrowserEventEnvelope): void => {
          if (!closed) {
            controller.enqueue(SSE_ENCODER.encode(`data: ${serialized(event)}\n\n`));
          }
        };
        const heartbeat = setInterval(() => {
          if (!closed) {
            controller.enqueue(SSE_ENCODER.encode(": ping\n\n"));
          }
        }, SSE_HEARTBEAT_INTERVAL_MS);
        heartbeat.unref?.();
        const finish = (): void => {
          if (closed) {
            return;
          }
          release();
          controller.close();
        };
        const onAbort = finish;
        const releaseCapacity = capacity.acquire(key);
        release = () => {
          if (closed) {
            return;
          }
          closed = true;
          clearInterval(heartbeat);
          if (lifetime) {
            clearTimeout(lifetime);
          }
          request.signal.removeEventListener("abort", onAbort);
          access?.close();
          subscription?.unsubscribe();
          releaseCapacity();
        };
        request.signal.addEventListener("abort", onAbort, { once: true });
        if (request.signal.aborted) {
          finish();
          return;
        }
        // Platforms invoking app.handle() may not expose request cancellation; bound the subscription.
        lifetime = setTimeout(finish, SSE_CONNECTION_LIFETIME_MS);
        lifetime.unref?.();
        controller.enqueue(SSE_ENCODER.encode(": connected\n\n"));
        access = createSyncConnectionLifetime(sync, context, () => {
          send({
            channel: "sync",
            data: { context: "changed" },
            version: BROWSER_EVENT_PROTOCOL_VERSION,
          });
          finish();
        });
        access
          .acquire()
          .then(() =>
            closed
              ? undefined
              : subscribeSyncCursor(sync, development, (cursor) =>
                  send({
                    channel: "sync",
                    data: { cursor },
                    version: BROWSER_EVENT_PROTOCOL_VERSION,
                  })
                )
          )
          .then((next) => {
            if (!next) {
              return;
            }
            if (closed) {
              next.unsubscribe();
            } else {
              subscription = next;
            }
          })
          .catch(() => {
            finish();
          });
      },
    });
    return new Response(stream, {
      headers: {
        "cache-control": "no-cache, no-transform",
        "content-type": "text/event-stream; charset=utf-8",
      },
    });
  };
}
