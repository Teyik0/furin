import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserWindow } from "electrobun/main";
import type { RPCWithTransport } from "electrobun/main/rpc";
import { createAssociations } from "./associations";
import { isBootstrapUrl } from "./bootstrap";
import type {
  DesktopHost,
  DesktopIdentity,
  DesktopSnapshot,
  DesktopWindowOptions,
  NativeActionContext,
  OpenEvent,
} from "./capabilities";
import {
  createDesktopContext,
  executeDesktopCommand,
  inProcessTransport,
  toWire,
} from "./commands";
import type { DesktopConfig } from "./config";
import {
  DESKTOP_RESPONSE,
  getBrowserUrl,
  type OpenBrowserResult,
  parseDesktopRequest,
} from "./desktop-bridge";
import { getDesktopDevelopment } from "./development";
import { deliverToNativeOwner, openNativeInstance } from "./native-instance";
import { armNativeRestart, nativeLauncherPath } from "./native-restart";
import type { DesktopSdk } from "./native-sdk";
import { nativeLaunchEvents } from "./open-events";
import {
  type DesktopMode,
  type DesktopState,
  getDesktopEntry,
  getDesktopState,
  setDesktopContext,
  setDesktopHost,
} from "./registry";
import {
  type DesktopAppModule,
  type DesktopBackend,
  getExternalUrl,
  startDesktopBackend,
  withShutdownDeadline,
} from "./runtime";
import { defaultDesktopDataDir, resolveDesktopDataDir } from "./storage";

export interface StandardHostOptions {
  config: DesktopConfig;
  dataDir: string;
  load: () => Promise<DesktopAppModule>;
  /** Application-owned trusted server manager; also used by the native menu and tray. */
  manager?: (
    context: NativeActionContext & { backend?: DesktopBackend; startupError?: string }
  ) => void | Promise<void>;
  mode: DesktopMode;
  root: string;
  /** A client-only host must not load the application module. */
  startServer?: boolean;
  /** Explicit opt-in only. The script executes on each new document's dom-ready. */
  testScript?: string;
}

const PARENT_PID = /^[1-9]\d*$/;

/** The native entrypoint's default export holds the commands Elysia may call. */
function nativeCommands(module: unknown): unknown {
  return typeof module === "object" && module !== null ? Reflect.get(module, "default") : undefined;
}

function object(value: unknown): value is { [key: string]: unknown } {
  return value !== null && typeof value === "object";
}

function openEvent(url: URL): OpenEvent {
  return url.protocol === "file:"
    ? { type: "file", path: fileURLToPath(url) }
    : { type: "url", url: url.href };
}

function openBrowserUrl(sdk: DesktopSdk, destination: string, origin: string): OpenBrowserResult {
  const url = getBrowserUrl(destination, undefined);
  if (!url || (new URL(url).origin === origin && isBootstrapUrl(new URL(url)))) {
    return { ok: false, reason: "invalid-url" };
  }
  try {
    return sdk.Utils.openExternal(url) ? { ok: true } : { ok: false, reason: "open-failed" };
  } catch {
    return { ok: false, reason: "open-failed" };
  }
}

async function resolveOptions(
  sdk: DesktopSdk,
  identity: DesktopIdentity,
  mode: DesktopMode,
  development: Awaited<ReturnType<typeof getDesktopDevelopment>>
): Promise<StandardHostOptions> {
  const config: DesktopConfig =
    development?.config ?? (await Bun.file(join(dirname(Bun.main), "furin-host.json")).json());
  const root = development?.root ?? dirname(Bun.main);
  return {
    config,
    root,
    mode,
    dataDir:
      development?.dataDir ??
      (config.dataDir === undefined
        ? defaultDesktopDataDir(sdk.Utils.paths.appData, config.app.identifier, identity.channel)
        : await resolveDesktopDataDir(config.dataDir, { root, mode, channel: identity.channel })),
    load: () => import(pathToFileURL(join(dirname(Bun.main), "../furin/app.js")).href),
    // Development only: a packaged app never takes code from its launch environment.
    testScript:
      development && process.env.FURIN_NATIVE_TEST_SCRIPT
        ? await Bun.file(resolve(development.root, process.env.FURIN_NATIVE_TEST_SCRIPT)).text()
        : undefined,
  };
}

async function forwardQueued(dataDir: string, identity: DesktopIdentity, queued: OpenEvent[]) {
  if (!queued.length) {
    if (!(await deliverToNativeOwner(dataDir, identity))) {
      throw new Error("The native instance is unavailable.");
    }
    return;
  }
  for (const event of queued) {
    // biome-ignore lint/performance/noAwaitInLoops: Preserve ordering of OS-delivered native events.
    if (!(await deliverToNativeOwner(dataDir, identity, event))) {
      throw new Error("The native instance is unavailable.");
    }
  }
}

function installWindowSession(sdk: DesktopSdk, active: DesktopBackend): void {
  if (active.session) {
    const session = sdk.Session.fromPartition("persist:default");
    const cookie = {
      name: active.session.name,
      value: active.session.value,
      domain: new URL(active.origin).hostname,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "strict" as const,
    };
    if (!session.cookies.set(cookie)) {
      throw new Error("The native window session could not be installed.");
    }
    const installed = session.cookies
      .get({ name: cookie.name })
      .find((item) => item.value === cookie.value);
    if (
      !(
        installed?.httpOnly &&
        installed.secure &&
        installed.path === "/" &&
        installed.domain === cookie.domain &&
        installed.sameSite?.toLowerCase() === "strict"
      )
    ) {
      session.cookies.remove(active.origin, cookie.name);
      throw new Error(
        "The native SDK cannot preserve HttpOnly, Secure, host-only and SameSite window cookies. Update the SDK before opening TLS windows."
      );
    }
  }
}

/**
 * Composition of the public SDK, not a second native runtime or updater.
 * `launch` is the generated bootstrap's literal mode, or explicit options.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Startup coordinates the single SDK/controller owner and its failure cleanup in one scope.
export async function runStandardDesktopHost(
  sdk: DesktopSdk,
  launch: DesktopMode | StandardHostOptions,
  loadNativeEntry?: () => Promise<unknown>
): Promise<DesktopHost | undefined> {
  const queued: OpenEvent[] = [];
  // Events the SDK already emitted to native open-url listeners.
  const fromSdk = new WeakSet<OpenEvent>();
  // Backend delivery: in-process in builds, over the channel in development. False when unhandled.
  let deliverOpen: ((event: OpenEvent) => Promise<boolean>) | undefined;
  let phase: DesktopSnapshot["phase"] = "starting";
  let backend: DesktopBackend | undefined;
  let starting: Promise<DesktopBackend> | undefined;
  let instance: Awaited<ReturnType<typeof openNativeInstance>>;
  const lifetime = new AbortController();
  let native: unknown;
  let failureCode = 0;
  let startupError: string | undefined;
  let state: DesktopState | undefined;
  let window: BrowserWindow | undefined;
  const windows = new Map<string, BrowserWindow>();
  let closing: Promise<void> | undefined;
  let installing: Promise<void> | undefined;
  let restarting: Promise<void> | undefined;
  let quitRequested = false;
  let allowUpdateQuit = false;
  let identity: DesktopIdentity;
  let options: StandardHostOptions;
  let development: Awaited<ReturnType<typeof getDesktopDevelopment>>;
  // Application window policy: in-process in builds, read over the channel in development.
  let hooks:
    | {
        window?: DesktopWindowOptions;
        background?: () => boolean | Promise<boolean>;
      }
    | undefined;
  let requestDevelopmentRestart: (() => Promise<unknown>) | undefined;
  const requireBackend = () => {
    if (!backend || phase !== "ready") {
      throw new Error("Desktop application is not ready.");
    }
    return backend;
  };
  // The console never prints error details: native events can carry OAuth URLs.
  const report = (operation: "open" | "action" | "updates" | "quit") => (_error: unknown) => {
    console.error(`[furin-electrobun] Native ${operation} failed.`);
  };
  const context = (): NativeActionContext => ({ identity, desktop });
  const createWindow = <T extends RPCWithTransport>(
    name: string,
    selected: DesktopWindowOptions<T>,
    path: string
  ): BrowserWindow<T> => {
    const active = requireBackend();
    if (windows.has(name)) {
      throw new Error(`Desktop window already exists: ${name}`);
    }
    let platform: "mac" | "win" | "linux" = "linux";
    if (process.platform === "darwin") {
      platform = "mac";
    }
    if (process.platform === "win32") {
      platform = "win";
    }
    const packaged = options.config.build?.[platform];
    const renderer = selected.renderer ?? packaged?.defaultRenderer ?? "native";
    if (renderer === "cef" && !packaged?.bundleCEF) {
      throw new Error(`CEF windows require build.${platform}.bundleCEF: true.`);
    }
    const origins = [active.origin, active.bootstrapOrigin].filter(Boolean);
    installWindowSession(sdk, active);
    const created = new sdk.BrowserWindow<T>({
      title: identity.name,
      ...selected,
      url: active.createWindowUrl(path),
      html: null,
      viewsRoot: null,
      renderer,
      sandbox: selected.sandbox ?? !selected.rpc,
      allowedProtocols: { views: false, appData: false },
      navigationRules: JSON.stringify(["^*", ...origins.map((origin) => `${origin}/*`)]),
    });
    const newWindowEvent = `new-window-open-${created.webviewId}`;
    const hostMessageEvent = `host-message-${created.webviewId}`;
    windows.set(name, created);
    if (name === "main") {
      window = created;
    }
    created.on("close", () => {
      sdk.default.events.off?.(newWindowEvent, external);
      sdk.default.events.off?.(hostMessageEvent, hostMessage);
      windows.delete(name);
      if (window === created) {
        window = undefined;
      }
      if (phase !== "ready" || options.manager || windows.size !== 0) {
        return;
      }
      let background: boolean | Promise<boolean> = false;
      try {
        background = hooks?.background?.() ?? false;
      } catch (error) {
        report("action")(error);
      }
      Promise.resolve(background)
        // A window may have opened while the policy was pending.
        .then((keep) => (keep || windows.size !== 0 ? undefined : desktop.quit()))
        .catch(report("quit"));
    });
    const external = (event: unknown) => {
      if (!(object(event) && object(event.data))) {
        return;
      }
      const url = getExternalUrl(event.data.detail, origins);
      if (url) {
        sdk.Utils.openExternal(url);
      }
    };
    const hostMessage = (event: unknown) => {
      if (!(object(event) && object(event.data))) {
        return;
      }
      const message = parseDesktopRequest(event.data.detail);
      if (!message) {
        return;
      }
      let result: OpenBrowserResult = { ok: false, reason: "unavailable" };
      if (phase === "ready" && windows.get(name) === created) {
        result =
          message.command === "available"
            ? { ok: true }
            : openBrowserUrl(sdk, message.url, active.origin);
      }
      created.webview.executeJavascript(
        `window.dispatchEvent(new CustomEvent(${JSON.stringify(DESKTOP_RESPONSE)}, {detail: ${JSON.stringify({ id: message.id, result })}}));`
      );
    };
    created.webview?.on("will-navigate", external);
    sdk.default.events.on(newWindowEvent, external);
    sdk.default.events.on(hostMessageEvent, hostMessage);
    if (options.testScript) {
      const script = options.testScript;
      created.webview?.on("dom-ready", () => created.webview?.executeJavascript(script));
    }
    return created;
  };
  const open = (): BrowserWindow => {
    requireBackend();
    if (window) {
      window.show();
      window.activate();
      return window;
    }
    return createWindow("main", hooks?.window ?? {}, "/");
  };
  const closeWindows = () => {
    const failures: unknown[] = [];
    const attempt = (cleanup: () => void) => {
      try {
        cleanup();
      } catch (error) {
        failures.push(error);
      }
    };
    try {
      attempt(() => {
        for (const tray of sdk.Tray.getAll()) {
          attempt(() => tray.remove());
        }
      });
      for (const owned of windows.values()) {
        attempt(() => owned.webview?.setNavigationRules(["^*"]));
        attempt(() => owned.close());
      }
    } finally {
      window = undefined;
      windows.clear();
      setDesktopHost(undefined);
      setDesktopContext(undefined);
    }
    if (failures.length) {
      throw new AggregateError(failures, "Native window cleanup failed.");
    }
  };
  const quitNative = (code: number) => {
    const failures: unknown[] = [];
    let exitCode = code;
    try {
      closeWindows();
    } catch (error) {
      failures.push(error);
      exitCode = 1;
    }
    phase = "stopped";
    try {
      const result: unknown = sdk.Utils.quit(exitCode);
      quitRequested = result !== false;
    } catch (error) {
      process.exitCode = 1;
      failures.push(error);
    }
    if (failures.length) {
      report("quit")(failures[0]);
      if (failures.length === 1) {
        throw failures[0];
      }
      throw new AggregateError(failures, "Native shutdown failed.");
    }
  };
  const desktop: DesktopHost = {
    get window() {
      return window;
    },
    open,
    windows: {
      get: (name) => windows.get(name),
      create(name, { path, ...selected }) {
        if (name === "main") {
          throw new Error("The main window is reserved; use desktop.open().");
        }
        return createWindow(name, selected, path);
      },
    },
    browser: {
      open(destination) {
        const active = requireBackend();
        // A system browser cannot receive a natively installed TLS window session.
        // Its own session: the window's credential never leaves the webview.
        return !active.session && sdk.Utils.openExternal(active.createBrowserUrl(destination));
      },
    },
    associations: {
      read: (target) => association.read(target),
      requestDefault: (target) => association.requestDefault(target),
    },
    updates: {
      install() {
        if (installing) {
          return installing;
        }
        if (!(backend || options.manager)) {
          throw new Error("Desktop application is not ready.");
        }
        if (!sdk.Updater.updateInfo().updateReady) {
          return Promise.reject(new Error("Download an update first."));
        }
        phase = "updating";
        if (state) {
          state.paused = true;
        }
        installing = (async () => {
          try {
            // The SDK may exit right after the handoff: drain the whole backend first.
            await backend?.stop();
            allowUpdateQuit = true;
            await sdk.Updater.applyUpdate();
            const info = sdk.Updater.updateInfo();
            if (info.error) {
              throw new Error(info.error);
            }
            if (sdk.Updater.getStatusHistory().at(-1)?.status !== "launching-new-version") {
              throw new Error("Native update handoff was cancelled.");
            }
            phase = "quitting";
          } catch (error) {
            allowUpdateQuit = false;
            try {
              await sdk.Utils.showMessageBox({
                type: "error",
                title: "Update failed",
                message: "The update could not be installed. The application will restart.",
                detail: error instanceof Error ? error.message : String(error),
                buttons: ["Restart application"],
                defaultId: 0,
                cancelId: 0,
              });
              allowUpdateQuit = true;
              await desktop.restart();
            } catch (restartError) {
              // biome-ignore lint/style/useErrorCause: Preserve both update and restart failures.
              throw new AggregateError(
                [error, restartError],
                "Update handoff and native restart failed.",
                { cause: error }
              );
            }
            throw error;
          } finally {
            installing = undefined;
          }
        })();
        return installing;
      },
    },
    snapshot: () => ({
      phase,
      background: !window,
      windows: windows.size,
      webviews: sdk.BrowserView.getAll().length,
      trayVisible: sdk.Tray.getAll().some((tray) => tray.visible),
    }),
    restart() {
      if (restarting) {
        return restarting;
      }
      if (!(backend || options.manager) || closing) {
        return Promise.reject(new Error("Desktop application cannot restart now."));
      }
      restarting = (async () => {
        phase = "restarting";
        let cancel: (() => void) | undefined;
        if (requestDevelopmentRestart) {
          await requestDevelopmentRestart();
        } else {
          const launcher = nativeLauncherPath(Bun.main);
          const parent = process.env.ELECTROBUN_LAUNCHER_PID;
          const pids = [process.pid];
          if (parent && PARENT_PID.test(parent)) {
            pids.push(Number(parent));
          }
          const helper = await armNativeRestart(
            {
              launcher,
              cwd: dirname(launcher),
              pids,
              env: process.env,
            },
            join(dirname(Bun.main), "native-restart.js")
          );
          ({ cancel } = helper);
        }
        try {
          await desktop.quit();
        } catch (error) {
          if (!quitRequested) {
            cancel?.();
          }
          throw error;
        }
      })();
      return restarting;
    },
    quit() {
      if (installing && !allowUpdateQuit) {
        return Promise.reject(new Error("Native update in progress."));
      }
      closing ??= (async () => {
        phase = "quitting";
        lifetime.abort();
        let code = failureCode;
        try {
          await withShutdownDeadline(
            (async () => {
              if (starting && !backend) {
                await starting.catch((error: unknown) => {
                  if (error !== lifetime.signal.reason) {
                    throw error;
                  }
                });
              }
              await backend?.stop();
            })()
          );
        } catch (error) {
          code = 1;
          const timeout =
            error instanceof Error && error.message.includes("shutdown exceeded 5 seconds");
          if (timeout) {
            console.error("[furin-electrobun] Desktop shutdown exceeded 5 seconds.");
          }
          throw error;
        } finally {
          const backendCode = code;
          code = 1;
          try {
            await instance?.stop();
            code = backendCode;
          } finally {
            sdk.default.events.off?.("reopen", reopen);
            sdk.default.events.off?.("before-quit", beforeQuit);
            sdk.default.events.off?.("open-url", captureOpen);
            process.off("SIGINT", stop);
            process.off("SIGTERM", stop);
            sdk.Updater.onStatusChange(null);
            queued.length = 0;
            quitNative(code);
          }
        }
        if (!quitRequested) {
          throw new Error("Native quit was vetoed; restart was cancelled.");
        }
      })();
      return closing;
    },
  };
  const reopen = () => {
    if (phase === "ready") {
      if (!backend && options.manager) {
        Promise.resolve()
          .then(() => options.manager?.({ ...context(), backend, startupError }))
          .catch(report("action"));
      } else {
        try {
          open();
        } catch (error) {
          report("open")(error);
        }
      }
    }
  };
  let association: ReturnType<typeof createAssociations>;
  const beforeQuit = (event: unknown) => {
    if (!object(event) || phase === "stopped" || allowUpdateQuit) {
      return;
    }
    event.response = { allow: false };
    if (!installing) {
      desktop.quit().catch(report("quit"));
    }
  };
  sdk.default.events.on("reopen", reopen);
  sdk.default.events.on("before-quit", beforeQuit);
  const stop = () => {
    desktop.quit().catch(report("quit"));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let flushing = false;
  let reemitting = false;
  // One delivery at a time preserves OS order across asynchronous backend handlers.
  const flush = async () => {
    if (flushing) {
      return;
    }
    flushing = true;
    try {
      while (phase === "ready" && queued.length) {
        const event = queued.shift() as OpenEvent;
        try {
          // biome-ignore lint/performance/noAwaitInLoops: Preserve ordering of OS-delivered native events.
          if (!((await deliverOpen?.(event)) || fromSdk.has(event))) {
            reemitting = true;
            try {
              sdk.default.events.emitEvent(
                sdk.default.events.events.app.openUrl({
                  url: event.type === "url" ? event.url : pathToFileURL(event.path).href,
                })
              );
            } finally {
              reemitting = false;
            }
          }
        } catch (error) {
          report("open")(error);
        }
      }
    } finally {
      flushing = false;
    }
  };
  const captureOpen = (event: unknown) => {
    if (
      reemitting ||
      !(object(event) && object(event.data) && typeof event.data.url === "string") ||
      !URL.canParse(event.data.url)
    ) {
      return;
    }
    let input: OpenEvent;
    try {
      // fileURLToPath rejects some parseable file: URLs, such as a foreign host.
      input = openEvent(new URL(event.data.url));
    } catch (error) {
      report("open")(error);
      return;
    }
    fromSdk.add(input);
    queued.push(input);
    flush();
  };
  // Before any await: the SDK may emit a cold-start open-url while the host initializes.
  sdk.default.events.on("open-url", captureOpen);
  try {
    // SDK metadata resolves relative to native launch CWD and caches its result.
    identity = await sdk.Updater.getLocalInfo();
    const mode = typeof launch === "string" ? launch : launch.mode;
    // Like Electron fuses: a build never reads the development channel from its environment.
    development = mode === "dev" ? await getDesktopDevelopment() : undefined;
    options =
      typeof launch === "string" ? await resolveOptions(sdk, identity, mode, development) : launch;
    const { config } = options;
    lifetime.signal.throwIfAborted();
    if (identity.identifier !== config.app.identifier) {
      throw new Error("SDK identity does not match desktop configuration.");
    }
    if (!isAbsolute(options.dataDir)) {
      throw new Error("Native host dataDir must be absolute.");
    }
    association = createAssociations({
      identity,
      dataDir: options.dataDir,
      helper: join(dirname(Bun.main), "native-open.js"),
      openExternal: (url) => sdk.Utils.openExternal(url),
    });
    if (
      (config.protocols ?? []).some((scheme) => !(config.app?.urlSchemes ?? []).includes(scheme))
    ) {
      throw new Error("Registered protocols must also be declared in app.urlSchemes.");
    }
    const initial = process.env.FURIN_NATIVE_OPEN;
    delete process.env.FURIN_NATIVE_OPEN;
    if (initial) {
      try {
        queued.push(openEvent(new URL(initial)));
      } catch {
        console.error("[furin-electrobun] Invalid native open event.");
      }
    }
    queued.push(
      ...nativeLaunchEvents(
        Bun.argv.slice(2),
        config.app?.urlSchemes ?? [],
        config.app?.fileAssociations?.flatMap((item) =>
          item.ext.map((extension) => extension.toLowerCase())
        ) ?? [],
        options.root
      )
    );
    instance = await openNativeInstance({
      dataDir: options.dataDir,
      identity,
      schemes: config.app?.urlSchemes ?? [],
      extensions:
        config.app?.fileAssociations?.flatMap((item) =>
          item.ext.map((extension) => extension.toLowerCase())
        ) ?? [],
      onOpen(event) {
        queued.push(event);
        flush();
      },
      onActivate: reopen,
    });
    if (!instance) {
      await forwardQueued(options.dataDir, identity, queued);
      sdk.default.events.off?.("reopen", reopen);
      sdk.default.events.off?.("before-quit", beforeQuit);
      sdk.default.events.off?.("open-url", captureOpen);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      phase = "stopped";
      sdk.Utils.quit(0);
      return;
    }
    await association.registerHandlers({
      protocols: config.protocols ?? [],
      schemes: config.app?.urlSchemes ?? [],
      files: (config.app?.fileAssociations ?? []).map((item) => ({
        name: item.name,
        extensions: item.ext,
        mimeType: item.mimeType,
      })),
    });
    setDesktopHost(desktop);
    const elysiaContext = createDesktopContext(inProcessTransport(desktop, () => native));
    setDesktopContext(elysiaContext);
    if (development) {
      const connection = await development.connect(
        async (command) => toWire(await executeDesktopCommand(desktop, native, command)),
        () => {
          // The development session ended: never leave an orphaned native window behind.
          setTimeout(() => process.exit(1), 5000).unref();
          desktop.quit().catch(report("quit"));
        }
      );
      native = nativeCommands(await loadNativeEntry?.());
      const { info } = connection;
      hooks = { window: info.window, background: connection.background };
      requestDevelopmentRestart = connection.requestRestart;
      deliverOpen = connection.open;
      ({ backend } = connection);
    } else if (options.startServer !== false) {
      try {
        starting = startDesktopBackend(
          async () => {
            const module = await options.load();
            state = module.default ? getDesktopState(module.default) : getDesktopEntry()?.state;
            native = nativeCommands(await loadNativeEntry?.());
            return module;
          },
          options.dataDir,
          options.mode,
          { kind: "desktop", identity, desktop: elysiaContext, signal: lifetime.signal }
        );
        backend = await starting;
        hooks = state?.hooks;
        const onOpen = state?.hooks?.onOpen;
        if (onOpen) {
          deliverOpen = async (event) => {
            await onOpen(event);
            return true;
          };
        }
      } catch (error) {
        if (!options.manager) {
          throw error;
        }
        startupError = error instanceof Error ? error.message : "The local server could not start.";
        starting = undefined;
      }
    }
    lifetime.signal.throwIfAborted();
    phase = "ready";
    flush();
    await options.manager?.({ ...context(), backend, startupError });
    if (backend) {
      open();
    }
    return desktop;
  } catch (error) {
    const cancelled = !!closing && error === lifetime.signal.reason;
    if (!cancelled) {
      failureCode = 1;
      console.error("[furin-electrobun] Native startup failed:", error);
    }
    try {
      await desktop.quit();
    } catch (cleanup) {
      // biome-ignore lint/style/useErrorCause: Preserve both the original startup failure and cleanup failure.
      throw new AggregateError([error, cleanup], "Native startup and cleanup failed.", {
        cause: error,
      });
    }
    if (!cancelled) {
      throw error;
    }
  }
}
