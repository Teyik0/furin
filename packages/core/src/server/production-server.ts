import type { AnyElysia } from "elysia";
import { closeBrowserEventConnections } from "./browser-events/shutdown.ts";
import { waitForPendingISRRevalidations } from "./cache/isr.ts";
import { setRequestEvlogWaitUntil, setRuntimeEvlogWaitUntil } from "./evlog.ts";
import { closeSyncCursorStates, waitForSyncCursorUnsubscriptions } from "./sync/stream.ts";

const DEFAULT_PRE_STOP_DELAY_MS = 5000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
// `true` skips the pre-stop delay: it lets a load balancer drain before SIGTERM, not before Ctrl-C.
type Shutdown = (immediate: boolean) => Promise<void>;
const activeShutdowns = new Set<Shutdown>();
const syncDrainsReached = new Set<Shutdown>();

const signalShutdown = (immediate: boolean): void => {
  Promise.allSettled([...activeShutdowns].map((stop) => stop(immediate))).then((results) => {
    let code = process.exitCode ?? 0;
    for (const result of results) {
      if (result.status === "rejected") {
        console.error("[furin] Graceful shutdown failed", result.reason);
        code = 1;
      }
    }
    process.exit(code);
  });
};
const onSigterm = () => signalShutdown(false);
const onSigint = () => signalShutdown(true);

export type ProductionServerOptions = {
  app: AnyElysia;
  idleTimeout?: number;
  onShutdown?: () => Promise<void> | void;
  preStopDelayMs?: number;
  shutdownTimeoutMs?: number;
} & ({ port: number; unix?: never } | { port?: never; unix: string });

export function startProductionServer(options: ProductionServerOptions): {
  server: Bun.Server<unknown>;
  shutdown: () => Promise<void>;
} {
  const { app } = options;
  const pendingEmissions = new Set<Promise<unknown>>();
  let draining = false;
  let rejecting = false;

  const trackEmission = (emission: Promise<unknown>): void => {
    pendingEmissions.add(emission);
    emission.finally(() => pendingEmissions.delete(emission)).catch(() => undefined);
  };
  // Request logs drain on the server that received them; the process-wide
  // registration covers emissions without a request (ISR background renders).
  const unregisterWaitUntil = setRuntimeEvlogWaitUntil(trackEmission);

  app
    .wrap((fetch) => async (request, ...rest) => {
      const path = new URL(request.url).pathname;
      if (rejecting && path !== "/_furin/health/live" && path !== "/_furin/health/ready") {
        return new Response("Service Unavailable", {
          headers: { connection: "close" },
          status: 503,
        });
      }
      setRequestEvlogWaitUntil(request, trackEmission);
      // A WebSocket upgrade has no response.
      const response: Response | undefined = await fetch(request, ...rest);
      if (draining) {
        // Bun closes the connection after this response, so a proxy opens its next one elsewhere.
        response?.headers.set("connection", "close");
      }
      return response as Response;
    })
    .get("/_furin/health/live", () =>
      Response.json({ status: "alive" }, { headers: { "cache-control": "no-store" } })
    )
    .get("/_furin/health/ready", () =>
      Response.json(
        { status: draining ? "draining" : "ready" },
        { headers: { "cache-control": "no-store" }, status: draining ? 503 : 200 }
      )
    );

  const { idleTimeout, port, unix } = options;
  // A Unix socket clears the TCP address the app declares in `serve`: Bun
  // refuses `unix` and `hostname` together.
  const address = unix === undefined ? { port } : { hostname: undefined, port: undefined, unix };
  if (idleTimeout !== undefined) {
    // Bun applies it to Unix sockets too; only its types reject the pair.
    Object.assign(address, { idleTimeout });
  }
  app.listen(address);
  const { server } = app;
  if (!server) {
    throw new Error("[furin] Bun server did not start");
  }

  let shutdownPromise: Promise<void> | undefined;
  let skipPreStopDelay: (() => void) | undefined;
  const drainSync = (): Promise<void> => {
    syncDrainsReached.add(stop);
    return syncDrainsReached.size === activeShutdowns.size
      ? closeSyncCursorStates()
      : waitForSyncCursorUnsubscriptions();
  };
  const stop: Shutdown = (immediate) => {
    if (shutdownPromise) {
      if (immediate) {
        skipPreStopDelay?.();
      }
      return shutdownPromise;
    }
    draining = true;
    const timeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    const delayMs = immediate ? 0 : (options.preStopDelayMs ?? DEFAULT_PRE_STOP_DELAY_MS);
    shutdownPromise = (async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let forced = false;
      try {
        await new Promise<void>((resolve) => {
          const delay = setTimeout(resolve, delayMs);
          skipPreStopDelay = () => {
            clearTimeout(delay);
            resolve();
          };
        });
        rejecting = true;
        const deadline = new Promise<void>((resolve, reject) => {
          timeout = setTimeout(() => {
            forced = true;
            console.error("[furin] Shutdown deadline exceeded; forcing server stop");
            const stopped = server.stop(true);
            Promise.resolve(app.stop(true)).catch((error: unknown) => {
              console.error("[furin] Forced Elysia app cleanup failed", error);
            });
            drainSync().catch((error: unknown) => {
              console.error("[furin] Forced Sync cursor cleanup failed", error);
            });
            stopped.then(resolve, (error: unknown) => {
              console.error("[furin] Forced server stop failed", error);
              reject(error);
            });
          }, timeoutMs);
        });
        const drain = async (): Promise<void> => {
          const steps = [
            () => closeBrowserEventConnections(server),
            () => {
              server.closeIdleConnections();
              return server.stop();
            },
            waitForPendingISRRevalidations,
            () => Promise.allSettled([...pendingEmissions]),
            drainSync,
            () => app.stop(),
            () => options.onShutdown?.(),
          ];
          for (const step of steps) {
            if (forced) {
              return;
            }
            // biome-ignore lint/performance/noAwaitInLoops: each shutdown stage depends on the preceding drain.
            await step();
          }
        };
        await Promise.race([drain(), deadline]);
      } finally {
        if (timeout) {
          clearTimeout(timeout);
        }
        activeShutdowns.delete(stop);
        syncDrainsReached.delete(stop);
        if (activeShutdowns.size === 0) {
          process.off("SIGTERM", onSigterm);
          process.off("SIGINT", onSigint);
        }
        unregisterWaitUntil();
      }
    })();
    return shutdownPromise;
  };

  if (activeShutdowns.size === 0) {
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);
  }
  activeShutdowns.add(stop);
  return { server, shutdown: () => stop(false) };
}
