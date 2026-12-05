import { mkdir } from "node:fs/promises";
import type { ElysiaConfig } from "elysia/types";
import { type Bootstrap, createBootstrap, type DesktopSession, localOrigin } from "./bootstrap";
import type { ApplicationRuntime } from "./capabilities";
import { getBrowserUrl } from "./desktop-bridge";
import {
  activateDesktopApp,
  type DesktopEntry,
  type DesktopMode,
  getDesktopState,
  withDesktopEntry,
} from "./registry";

export function getExternalUrl(
  detail: unknown,
  localOrigins: readonly string[]
): string | undefined {
  try {
    const value: unknown =
      typeof detail === "string" && detail.startsWith("{") ? JSON.parse(detail) : detail;
    const candidate =
      typeof value === "object" && value !== null && "url" in value ? value.url : value;
    if (typeof candidate !== "string") {
      return undefined;
    }
    const resolved = getBrowserUrl(candidate, undefined);
    if (resolved && !localOrigins.includes(new URL(resolved).origin)) {
      return resolved;
    }
  } catch {
    // Malformed native event details cannot grant navigation capabilities.
  }
}

export interface DesktopApp {
  "~config"?: Pick<ElysiaConfig<string, "local">, "serve">;
  listen: (
    options: {
      hostname: string;
      port: number;
      development: boolean;
    },
    callback: (server: { port?: number; stop: (force: boolean) => void | Promise<void> }) => void
  ) => DesktopApp;
  onStop: (handler: () => void) => unknown;
  server?: { hostname?: string; port?: number; url: URL };
  stop: (closeActiveConnections: boolean) => Promise<void> | undefined;
}

export interface DesktopAppModule {
  default?: DesktopApp;
}

/** In-process host capabilities. Never expose the cookie to browser scripts or logs. */
export interface DesktopBackend {
  /** Always empty: every bootstrap is redeemed on the app origin. */
  bootstrapOrigin: string;
  cookie: string;
  /** A one-use system-browser link granting its own session, never the window's credential. */
  createBrowserUrl: (destination?: string) => string;
  createWindowUrl: (destination?: string) => string;
  origin: string;
  /** Present only for a TLS listener: install it in the window's cookie store before navigation. */
  session?: DesktopSession & { secure: true };
  stop: () => Promise<void>;
  url: string;
}

async function withCancellation<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  if (!signal) {
    return pending;
  }
  const aborted = Promise.withResolvers<never>();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) {
    cancel();
  }
  try {
    return await Promise.race([pending, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function withDeadline<T>(pending: Promise<T>, duration: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message));
    }, duration);
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** One fixed grace period shared by runtime cleanup and owned-process supervision. */
export function withShutdownDeadline<T>(pending: Promise<T>): Promise<T> {
  return withDeadline(
    pending,
    5000,
    "Desktop shutdown exceeded 5 seconds; forced termination is required."
  );
}

function createBackend(
  origin: string,
  bootstrap: Bootstrap,
  stop: () => Promise<void>,
  isStopped: () => boolean
): DesktopBackend {
  const destination = (path?: string) => {
    if (isStopped()) {
      throw new Error("Desktop backend is stopped.");
    }
    const next = new URL(path ?? "/", origin);
    if (next.origin !== origin || next.username || next.password) {
      throw new Error("Desktop window destination must use the app origin.");
    }
    return next;
  };
  const createBrowserUrl = (path?: string) => bootstrap.issue(destination(path), "browser");
  if (origin.startsWith("http:")) {
    const createWindowUrl = (path?: string) => bootstrap.issue(destination(path), "window");
    return {
      origin,
      bootstrapOrigin: "",
      url: createWindowUrl("/"),
      cookie: bootstrap.cookie,
      createBrowserUrl,
      createWindowUrl,
      stop,
    };
  }
  // The host installs this cookie natively, before the first TLS navigation.
  return {
    origin,
    bootstrapOrigin: "",
    url: `${origin}/`,
    cookie: bootstrap.cookie,
    session: { ...bootstrap.session, secure: true },
    createBrowserUrl,
    createWindowUrl: (path) => destination(path).href,
    stop,
  };
}

/** Opens the application's own listener using its configured interface. */
function listenDesktop(
  app: DesktopApp,
  mode: DesktopMode,
  validate: () => void,
  listeningReady: PromiseWithResolvers<void>
): string {
  const serve = app["~config"]?.serve;
  const hostname = serve?.hostname ?? "127.0.0.1";
  if (serve?.unix !== undefined) {
    throw new Error("Desktop requires a TCP listener with a port.");
  }
  const listening = app.listen(
    {
      hostname,
      port: Number(serve?.port ?? 0),
      development: mode === "dev",
    },
    (server) => {
      try {
        validate();
        listeningReady.resolve();
      } catch (error) {
        // Stop the native listener in this callback, before readiness or
        // another event-loop turn can expose a late native HTML route.
        Promise.resolve(server.stop(true)).catch(console.error);
        listeningReady.reject(error);
      }
    }
  );
  if (!listening.server?.port) {
    throw new Error("Elysia did not create a desktop server.");
  }
  return localOrigin(listening.server.url);
}

export async function startDesktopBackend(
  load: () => Promise<DesktopAppModule>,
  dataDir: string,
  mode: DesktopMode,
  runtime?: ApplicationRuntime
): Promise<DesktopBackend> {
  const nativeSignal = runtime?.kind === "desktop" ? runtime.signal : undefined;
  nativeSignal?.throwIfAborted();
  await mkdir(dataDir, { recursive: true });
  nativeSignal?.throwIfAborted();
  process.env.FURIN_APP_DATA_DIR = dataDir;
  // One startup budget, starting before the application import evaluates.
  const deadline = Date.now() + 30_000;
  let module: DesktopAppModule | undefined;
  let app: DesktopApp | undefined;
  let origin = "";
  const bootstrap = createBootstrap(crypto.randomUUID(), () => origin);
  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    // Quitting ends every system-browser session at once.
    bootstrap.close();
    stopped ??= withShutdownDeadline(
      (async () => {
        try {
          await (app ?? entry.app)?.stop(true);
        } finally {
          await (app ? getDesktopState(app) : entry.state)?.stop();
        }
      })()
    );
    return stopped;
  };
  const { guard, redeem: webBootstrap } = bootstrap;
  const entry: DesktopEntry = { guard, mode, runtime, webBootstrap };
  const startup = new AbortController();
  const listeningReady = Promise.withResolvers<void>();
  try {
    module = await withDesktopEntry(entry, () =>
      withDeadline(
        withCancellation(load(), nativeSignal),
        30_000,
        "Desktop startup exceeded 30 seconds while importing the application."
      )
    );
    app = module.default ?? entry.app;
    if (!app || typeof app.listen !== "function" || typeof app.stop !== "function") {
      throw new Error("Desktop entry must install desktopApp() or default-export an Elysia app.");
    }
    const state = getDesktopState(app);
    if (state) {
      state.runtime = runtime;
    }
    if (app.server && !state?.listening) {
      throw new Error(
        "Desktop app is already listening. Guard web boot with if (import.meta.main)."
      );
    }
    const activeApp = app;
    const loaded = module;
    // The plugin registered cleanup before any request could seal Elysia.
    state?.closed?.then(async () => {
      try {
        await activeApp.stop(true);
      } catch (error) {
        listeningReady.reject(error);
        return;
      }
      listeningReady.reject(
        new Error("Elysia stopped before desktop startup completed; check source setup errors.")
      );
    });
    listeningReady.promise.catch(() => undefined);
    return await withDeadline(
      withCancellation(
        (async () => {
          const validate = await activateDesktopApp(activeApp, guard, webBootstrap, mode);
          startup.signal.throwIfAborted();
          nativeSignal?.throwIfAborted();
          startup.signal.throwIfAborted();
          const ownsListening = !!state?.listening && (!!activeApp.server || !loaded.default);
          if (!ownsListening && activeApp.server) {
            throw new Error("The desktop host owns listening.");
          }
          if (ownsListening) {
            await Promise.race([state.listening, listeningReady.promise]);
            const { server } = activeApp;
            if (!server?.port) {
              throw new Error("Desktop requires a TCP listener with a port.");
            }
            origin = localOrigin(server.url);
          } else {
            origin = listenDesktop(activeApp, mode, validate, listeningReady);
            await listeningReady.promise;
          }
          const backend = createBackend(origin, bootstrap, stop, () => !!stopped);
          await state?.ready?.();
          startup.signal.throwIfAborted();
          nativeSignal?.throwIfAborted();
          return backend;
        })(),
        nativeSignal
      ),
      deadline - Date.now(),
      "Desktop startup exceeded 30 seconds while waiting for Elysia setup."
    );
  } catch (error) {
    if (!nativeSignal?.aborted || error !== nativeSignal.reason) {
      // Cleanup or the SDK's synchronous quit may prevent a later rethrow from printing.
      console.error("[furin-electrobun] Desktop startup failed:", error);
    }
    startup.abort(error);
    try {
      await stop();
    } catch (cleanupError) {
      // biome-ignore lint/style/useErrorCause: Startup is the primary cause; cleanup is preserved in the errors array.
      throw new AggregateError(
        [error, cleanupError],
        "Desktop startup failed and cleanup also failed.",
        { cause: error }
      );
    }
    throw error;
  }
}
