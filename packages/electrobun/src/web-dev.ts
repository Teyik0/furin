import type { AnyElysia } from "elysia";
import { type Bootstrap, createBootstrap, FORWARDED, localOrigin } from "./bootstrap";
import { type DesktopEntry, getDesktopState, withDesktopEntry } from "./registry";

interface WebOwner {
  bootstrap: Bootstrap;
  /** The origin whose bootstrap was already handed to the browser. */
  opened: string | undefined;
  origin: string;
}

const ownerKey: unique symbol = Symbol.for("@teyik0/furin-electrobun/web-dev-owner/v2");
const memory = globalThis as typeof globalThis & { [ownerKey]?: WebOwner };

function createOwner(): WebOwner {
  const owner: WebOwner = {
    bootstrap: createBootstrap(crypto.randomUUID(), () => owner.origin),
    opened: undefined,
    origin: "",
  };
  return owner;
}

/** CLI-only owner bootstrap. Does not install a native runtime or load the SDK. */
export function createWebDevelopment() {
  // The owner session survives hot reloads, like the browser tab holding it.
  const owner = (memory[ownerKey] ??= createOwner());
  let active = true;
  const entry: DesktopEntry = {
    webDevelopment: true,
    mode: "dev",
    runtime: undefined,
    webBootstrap: owner.bootstrap.redeem,
    guard(request) {
      if (!active || FORWARDED.some((name) => request.headers.has(name))) {
        return new Response("Forbidden", { status: 403 });
      }
      return owner.bootstrap.guard(request);
    },
  };
  return {
    load<T>(load: () => Promise<T>): Promise<T> {
      return withDesktopEntry(entry, load);
    },
    async ready(app: AnyElysia) {
      const state = getDesktopState(app);
      if (!(state && app.server)) {
        return;
      }
      const origin = localOrigin(app.server.url);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname)) {
        throw new Error(
          "Web development owner bootstrap requires a loopback or wildcard listener."
        );
      }
      owner.origin = origin;
      await state.ready?.();
      if (owner.opened === origin) {
        return;
      }
      // Pass the single-use capability directly to the OS browser, never to logs or disk.
      const destination = owner.bootstrap.issue(new URL("/", origin), "window");
      let command = ["xdg-open", destination];
      if (process.platform === "darwin") {
        command = ["open", destination];
      } else if (process.platform === "win32") {
        command = ["rundll32", "url.dll,FileProtocolHandler", destination];
      }
      try {
        const browser = Bun.spawn(command, {
          detached: true,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        browser.unref();
        // An opener may live as long as the browser; only wait for early launch failures.
        const grace = Promise.withResolvers<number>();
        const timer = setTimeout(() => grace.resolve(0), 1000);
        try {
          if ((await Promise.race([browser.exited, grace.promise])) !== 0) {
            throw new Error("Browser launch failed");
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // biome-ignore lint/style/useErrorCause: OS spawn errors can expose the private bootstrap token.
        throw new Error("Could not open the web development owner session in the system browser.");
      }
      owner.opened = origin;
    },
    stop() {
      active = false;
      return Promise.resolve();
    },
  };
}
