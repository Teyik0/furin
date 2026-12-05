import { existsSync, readFileSync, watch } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { AnyElysia } from "elysia";
import { type Bootstrap, createBootstrap, localOrigin } from "./bootstrap";
import type { DesktopAppOptions, OpenEvent } from "./capabilities";
import { backendDependencies, type DesktopDevelopmentSettings } from "./cli";
import { createDesktopContext, type DesktopCommand } from "./commands";
import { type ChannelPeer, createChannelPeer } from "./dev-channel";
import {
  type DesktopEntry,
  getDesktopState,
  setDesktopContext,
  withDesktopEntry,
} from "./registry";

/** Messages the native shell sends to the hot backend. */
export type ShellRequest =
  | { type: "backend" }
  | { type: "background" }
  | { type: "open"; event: OpenEvent }
  | { type: "restart" };

export interface BackendInfo {
  key: string;
  origin: string;
  window: DesktopAppOptions["window"];
}

interface Owner {
  bootstrap: Bootstrap;
  building: boolean;
  channel: { url: string };
  hooks: DesktopAppOptions | undefined;
  key: string;
  launches: number;
  launching: Promise<void> | undefined;
  origin: string;
  peer: ChannelPeer | undefined;
  /** Set while no started backend owns the hooks: from a hot reload's stop until the next ready. */
  reloading: PromiseWithResolvers<void> | undefined;
  restart: boolean;
  settings: DesktopDevelopmentSettings;
  shell: Bun.Subprocess | undefined;
  socket: unknown;
  stale: boolean;
}

// Bun --hot re-evaluates this module but keeps globalThis: the shell and channel survive reloads.
const ownerKey: unique symbol = Symbol.for("@teyik0/furin-electrobun/desktop-dev-owner");
const memory = globalThis as typeof globalThis & { [ownerKey]?: Owner };

function readSettings(): DesktopDevelopmentSettings {
  const path = process.env.FURIN_DESKTOP_DEV;
  if (!path) {
    throw new Error("Desktop development settings are missing; run furin dev.");
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

async function handleShell(owner: Owner, request: ShellRequest): Promise<unknown> {
  switch (request.type) {
    case "backend":
      return {
        key: owner.key,
        origin: owner.origin,
        window: owner.hooks?.window,
      } satisfies BackendInfo;
    case "background":
      return owner.hooks?.background?.() ?? false;
    case "open":
      // A stopped backend's services are closed: hold the event for its replacement.
      while (owner.reloading) {
        // biome-ignore lint/performance/noAwaitInLoops: A failed reload is followed by another one.
        await owner.reloading.promise;
      }
      // Read at delivery time: hot reloads replace the hooks of the running backend.
      if (!owner.hooks?.onOpen) {
        return false;
      }
      await owner.hooks.onOpen(request.event);
      return true;
    case "restart":
      owner.restart = true;
      return;
    default:
      throw new Error("Unknown shell request.");
  }
}

function openChannel(owner: Owner) {
  const token = crypto.randomUUID();
  const server = Bun.serve<undefined>({
    // Under --hot, Bun reloads id-less servers in place: the app's listener would replace this one.
    id: "@teyik0/furin-electrobun/desktop-channel",
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bun) {
      if (new URL(request.url).searchParams.get("token") !== token) {
        return new Response("Forbidden", { status: 403 });
      }
      return bun.upgrade(request) ? undefined : new Response("Upgrade required", { status: 426 });
    },
    websocket: {
      open(socket) {
        owner.peer?.close("Desktop shell was replaced.");
        owner.socket = socket;
        owner.peer = createChannelPeer(
          (data) => socket.send(data),
          (body) => handleShell(owner, body as ShellRequest)
        );
        if (owner.restart) {
          // A relaunch was requested before this shell connected: its quit had no peer.
          owner.peer.request({ type: "quit" } satisfies DesktopCommand).catch(() => undefined);
        }
      },
      message(socket, data) {
        if (socket === owner.socket) {
          owner.peer?.receive(String(data));
        }
      },
      close(socket) {
        if (socket === owner.socket) {
          owner.peer?.close("Desktop shell disconnected.");
          owner.peer = undefined;
          owner.socket = undefined;
        }
      },
    },
  });
  return { url: `ws://127.0.0.1:${server.port}/?token=${token}` };
}

async function launchShell(owner: Owner): Promise<void> {
  const { channel, settings } = owner;
  const bunfig = join(settings.root, "bunfig.toml");
  const env = {
    ...process.env,
    FURIN_DESKTOP_CHANNEL: JSON.stringify(channel),
    BUN_OPTIONS:
      `${process.env.BUN_OPTIONS ?? ""} ${existsSync(bunfig) ? JSON.stringify(`--config=${bunfig}`) : ""}`.trim(),
  };
  owner.building = true;
  let code: number;
  try {
    do {
      // A native edit during this build marks it stale: rebuild before launching a shell.
      owner.stale = false;
      const build = Bun.spawn([process.execPath, settings.sdk, "build", "--env=dev"], {
        cwd: settings.generated,
        env,
        stdout: "inherit",
        stderr: "inherit",
      });
      // biome-ignore lint/performance/noAwaitInLoops: Builds are sequential by design.
      code = await build.exited;
    } while (owner.stale);
  } finally {
    // A failed spawn must not leave later native edits waiting on a build that never ends.
    owner.building = false;
  }
  if (code !== 0) {
    console.error("[furin-electrobun] Desktop shell build failed; waiting for native changes.");
    return;
  }
  owner.launches += 1;
  const shell = Bun.spawn([process.execPath, settings.sdk, "run", "--env=dev"], {
    cwd: settings.generated,
    env,
    stdout: "inherit",
    stderr: "inherit",
    // Its own process group: Ctrl-C reaches the backend, which then closes the channel.
    detached: process.platform !== "win32",
  });
  owner.shell = shell;
  shell.exited
    .then(() => {
      owner.shell = undefined;
      if (!owner.restart) {
        // Quitting the desktop app ends the development session, as a packaged app would.
        process.kill(process.pid, "SIGINT");
        return;
      }
      owner.restart = false;
      return launchShell(owner);
    })
    .catch(console.error);
}

/** Relaunches only the shell when its native import graph changes; the backend stays hot. */
async function watchNative(owner: Owner) {
  const { settings } = owner;
  if (!settings.nativeEntry) {
    return;
  }
  const root = await realpath(settings.root);
  const entry = join(root, settings.nativeEntry);
  const scan = () =>
    backendDependencies(root, [entry], settings.sdkAliases, settings.nativeAliases);
  let graph: Set<string> | undefined;
  // Changes observed while the first graph is being built.
  const early = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      // A failed scan keeps the previous graph, so fixing any of its modules relaunches.
      graph = (await scan()) ?? graph;
      if (!owner.launching) {
        // The first launch has not started yet; it will build the current sources.
        return;
      }
      if (owner.building) {
        owner.stale = true;
        return;
      }
      if (!owner.shell) {
        // The previous shell build failed: this native edit may have repaired it.
        launchShell(owner).catch(console.error);
        return;
      }
      owner.restart = true;
      owner.peer?.request({ type: "quit" } satisfies DesktopCommand).catch(() => undefined);
    }, 150);
  };
  watch(root, { recursive: true }, (_event, filename) => {
    if (!filename) {
      return;
    }
    const path = join(root, filename);
    if (!graph) {
      early.add(path);
    } else if (graph.has(path)) {
      changed();
    }
  });
  const initial = (await scan()) ?? new Set([entry]);
  graph = initial;
  if ([...early].some((path) => initial.has(path))) {
    changed();
  }
}

/** Expiring links only: Enter prints a fresh one instead of leaving a live capability in scrollback. */
function printBrowserLink(owner: Owner) {
  if (!owner.origin) {
    return;
  }
  const link = owner.bootstrap.issue(new URL("/", owner.origin), "browser");
  console.log(`[furin] Open in browser: ${link} (single-use, expires in 1 minute)`);
  console.log("[furin] Press Enter to print a fresh link.");
}

function startOwner(settings: DesktopDevelopmentSettings): Owner {
  const key = crypto.randomUUID();
  const owner: Owner = {
    bootstrap: createBootstrap(key, () => owner.origin),
    building: false,
    channel: { url: "" },
    hooks: undefined,
    key,
    launches: 0,
    launching: undefined,
    origin: "",
    peer: undefined,
    reloading: undefined,
    restart: false,
    settings,
    shell: undefined,
    socket: undefined,
    stale: false,
  };
  owner.channel = openChannel(owner);
  if (settings.browserLink) {
    process.stdin.on("data", () => printBrowserLink(owner));
  }
  watchNative(owner).catch(console.error);
  return owner;
}

/** Hot backend integration loaded by Furin's development worker for desktop projects. */
export function createDevelopment() {
  const settings = readSettings();
  const owner = (memory[ownerKey] ??= startOwner(settings));
  const context = createDesktopContext((command) =>
    owner.peer
      ? owner.peer.request(command)
      : Promise.reject(new Error("Desktop shell is not connected."))
  );
  setDesktopContext(context);
  process.env.FURIN_APP_DATA_DIR = settings.dataDir;
  const entry: DesktopEntry = {
    mode: "dev",
    runtime: {
      kind: "desktop",
      desktop: context,
      identity: { ...settings.config.app, channel: "dev" },
    },
    guard: owner.bootstrap.guard,
    webBootstrap: owner.bootstrap.redeem,
  };
  return {
    async load<T>(load: () => Promise<T>): Promise<T> {
      await mkdir(settings.dataDir, { recursive: true });
      return withDesktopEntry(entry, load);
    },
    async ready(app: AnyElysia) {
      const state = getDesktopState(app);
      if (!(state && app.server)) {
        throw new Error(
          'Desktop root must use desktopApp() from "@teyik0/furin-electrobun/server" before listening.'
        );
      }
      const origin = localOrigin(app.server.url);
      if (owner.origin && owner.origin !== origin && owner.shell) {
        // A new port (e.g. port 0) orphans open windows: relaunch the shell on the new origin.
        owner.restart = true;
        owner.peer?.request({ type: "quit" } satisfies DesktopCommand).catch(() => undefined);
      }
      owner.origin = origin;
      owner.hooks = state.hooks;
      owner.reloading?.resolve();
      owner.reloading = undefined;
      // Elysia stops this app before a hot reload imports its replacement.
      state.closed?.then(() => {
        if (owner.hooks === state.hooks) {
          owner.reloading ??= Promise.withResolvers<void>();
        }
      });
      await state.ready?.();
      if (!owner.launching && settings.browserLink) {
        // Printed, never opened: the owner clicks it when they want a browser tab.
        printBrowserLink(owner);
      }
      // Not awaited: a first SDK build can outlast the worker's startup budget.
      owner.launching ??= launchShell(owner).catch((error: unknown) => {
        console.error("[furin-electrobun] Desktop shell launch failed:", error);
      });
    },
    // Hot reloads stop the old application only; the shell keeps its windows.
    stop: () => Promise.resolve(),
  };
}
