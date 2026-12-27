import "../../setup/global.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  NavigationController,
  type NavigationControllerConfig,
} from "../../../src/client/router/navigation-controller.ts";
import { createOptimisticRuntime } from "../../../src/client/router/optimistic.ts";
import type { PageResult } from "../../../src/client/router/page-fetch.ts";
import { ROUTE_STYLES_ID } from "../../../src/client/router/route-styles.ts";
import type { LoadedClientRoute } from "../../../src/client/router/types.ts";
import { installDom, resetDomState, uninstallDom } from "../../support/dom.ts";

beforeEach(() => {
  installDom();
  resetDomState();
});

afterEach(async () => {
  await uninstallDom();
});

function createController(maxCacheSize: number) {
  const fetched: string[] = [];
  const fetchPage: NavigationControllerConfig["fetchPage"] = ({ href }) => {
    fetched.push(href);
    const result: PageResult = {
      kind: "page",
      reusable: () => true,
      state: { data: { href }, match: null },
    };
    return Promise.resolve(result);
  };
  const controller = new NavigationController({
    config: {
      basePath: "",
      defaultStaleTime: 30_000,
      fetchPage,
      maxCacheSize,
      resolvePending: () => Promise.resolve(undefined),
    },
    initial: { href: "/", isNavigating: false, resetVersion: 0, state: { data: {}, match: null } },
    optimistic: createOptimisticRuntime({
      basePath: "",
      onResponse: () => undefined,
      snapshot: () => ({ href: "/", loaded: true, pattern: "/" }),
    }),
  });
  return { controller, fetched };
}

test("evicts the oldest prefetch once the cache exceeds its size", async () => {
  const { controller, fetched } = createController(2);
  controller.prefetch("/a", undefined);
  controller.prefetch("/b", undefined);
  controller.prefetch("/c", undefined);
  await controller.navigate("/c");
  expect(fetched).toEqual(["/a", "/b", "/c"]);
  await controller.navigate("/a");
  expect(fetched).toEqual(["/a", "/b", "/c", "/a"]);
  expect(controller.getSnapshot().href).toBe("/a");
  expect(window.location.pathname).toBe("/a");
});

test("push and pop publish the same snapshot shape and track navigation status", async () => {
  const { controller, fetched } = createController(50);
  const statuses: boolean[] = [];
  controller.subscribe(() => statuses.push(controller.getSnapshot().isNavigating));
  await controller.navigate("/a");
  expect(controller.getSnapshot()).toMatchObject({
    href: "/a",
    isNavigating: false,
    resetVersion: 1,
    state: { data: { href: "/a" } },
  });
  history.pushState({ _furinKey: "popped" }, "", "/b?x=1");
  controller.popState();
  await Bun.sleep(0);
  expect(fetched).toEqual(["/a", "/b?x=1"]);
  expect(controller.getSnapshot()).toMatchObject({
    href: "/b?x=1",
    isNavigating: false,
    resetVersion: 2,
    state: { data: { href: "/b?x=1" } },
  });
  expect(controller.takeScrollInstruction()).toEqual({ key: "popped", type: "restore" });
  expect(statuses).toEqual([true, false, true, false]);
});

test("Back renders its URL when a library gave both entries the same Furin key", async () => {
  const { controller } = createController(50);
  await controller.navigate("/a");
  const { state } = history;
  history.pushState(state, "", "/a?x=1");
  await controller.refresh();
  expect(controller.getSnapshot().href).toBe("/a?x=1");
  // The entry Back returns to.
  history.replaceState(state, "", "/a");
  controller.popState();
  await Bun.sleep(0);
  expect(controller.getSnapshot().href).toBe("/a");
});

test("context invalidation fences ignored cancellation and aborts pending and committed transports", async () => {
  const { controller } = createController(50);
  const started = Promise.withResolvers<void>();
  const oldResult = Promise.withResolvers<PageResult>();
  const signals = new Map<string, AbortSignal | undefined>();
  controller.configure({
    basePath: "",
    defaultStaleTime: 30_000,
    maxCacheSize: 50,
    resolvePending: () => Promise.resolve(undefined),
    fetchPage: ({ href, signal }) => {
      signals.set(href, signal);
      if (href === "/private") {
        started.resolve();
        return oldResult.promise;
      }
      return Promise.resolve({
        kind: "page",
        reusable: () => true,
        state: { data: { message: "public" }, match: null },
      });
    },
  });
  await controller.navigate("/public");
  const navigation = controller.navigate("/private");
  await started.promise;
  const waitingForNavigation = controller.waitForUserNavigation();
  controller.invalidateContext();
  await waitingForNavigation;
  await navigation;
  expect(signals.get("/public")?.aborted).toBe(true);
  expect(signals.get("/private")?.aborted).toBe(true);
  expect(controller.getSnapshot().isNavigating).toBe(false);
  oldResult.resolve({
    kind: "page",
    reusable: () => true,
    state: { data: { message: "PRIVATE_BEFORE_REVOCATION" }, match: null },
  });
  await Bun.sleep(0);
  expect(controller.getSnapshot().href).toBe("/public");
  expect(controller.getSnapshot().state.data).toEqual({ message: "public" });
});

test("context refresh follows the current navigation instead of an obsolete request", async () => {
  const { controller } = createController(50);
  const firstResponse = Promise.withResolvers<PageResult>();
  const secondResponse = Promise.withResolvers<PageResult>();
  const firstStarted = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const requested: string[] = [];
  controller.configure({
    basePath: "",
    defaultStaleTime: 30_000,
    maxCacheSize: 50,
    resolvePending: () => Promise.resolve(undefined),
    fetchPage: ({ href }) => {
      requested.push(href);
      if (href === "/a") {
        firstStarted.resolve();
        return firstResponse.promise;
      }
      if (href === "/b") {
        secondStarted.resolve();
        return secondResponse.promise;
      }
      return Promise.resolve({
        kind: "page",
        reusable: () => true,
        state: { data: { message: "new-context" }, match: null },
      });
    },
  });
  const first = controller.navigate("/a");
  await firstStarted.promise;
  const refresh = controller.waitForUserNavigation().then(() => controller.refresh());
  const second = controller.navigate("/b");
  await secondStarted.promise;
  controller.invalidateContext();
  try {
    await Bun.sleep(0);
    expect(requested).toEqual(["/a", "/b", "/"]);
    expect(controller.getSnapshot().state.data).toEqual({ message: "new-context" });
  } finally {
    firstResponse.resolve({ kind: "aborted" });
    secondResponse.resolve({ kind: "aborted" });
    await Promise.all([first, second, refresh]);
  }
});

test("a navigation applies only the target route's stylesheets, once they load", async () => {
  const release = Promise.withResolvers<void>();
  using server = Bun.serve({
    fetch: async () => {
      await release.promise;
      return new Response(".auth{}", {
        headers: { "access-control-allow-origin": "*", "content-type": "text/css" },
      });
    },
    port: 0,
  });
  const href = `${server.url.origin}/auth.css`;
  // The shared DOM fails stylesheets at once; this test needs a real load.
  const { happyDOM } = window as unknown as {
    happyDOM: { settings: { enableCSSFileLoading: boolean } };
  };
  happyDOM.settings.enableCSSFileLoading = true;
  const styles = document.createElement("script");
  styles.type = "application/json";
  styles.id = ROUTE_STYLES_ID;
  styles.textContent = JSON.stringify({ "/login": [href] });
  document.body.append(styles);
  const { controller } = createController(50);
  controller.configure({
    basePath: "",
    defaultStaleTime: 30_000,
    maxCacheSize: 50,
    resolvePending: () => Promise.resolve(undefined),
    fetchPage: ({ href: page, currentMatch }) =>
      Promise.resolve(
        page === "/missing"
          ? {
              kind: "notFound",
              reusable: () => true,
              // An unknown URL keeps the committed match and renders the root not-found.
              state: { data: {}, match: currentMatch(), notFound: {}, notFoundBoundaries: [] },
            }
          : {
              kind: "page",
              reusable: () => true,
              state: { data: {}, match: { pattern: page } as LoadedClientRoute },
            }
      ),
  });
  const authStylesheets = () =>
    document.head.querySelectorAll(`link[rel="stylesheet"][href="${href}"]`);
  const authApplied = () => authStylesheets()[0]?.getAttribute("media") === null;

  controller.prefetch("/login", undefined);
  await Bun.sleep(10);
  expect(authStylesheets()).toHaveLength(0);

  const navigation = controller.navigate("/login");
  await Bun.sleep(10);
  expect(authStylesheets()).toHaveLength(1);
  expect(authApplied()).toBe(false);
  expect(controller.getSnapshot().href).toBe("/");

  release.resolve();
  await navigation;
  expect(controller.getSnapshot().href).toBe("/login");
  expect(authApplied()).toBe(true);

  await controller.navigate("/");
  expect(authApplied()).toBe(false);
  await controller.navigate("/login");
  expect(authStylesheets()).toHaveLength(1);
  expect(authApplied()).toBe(true);

  await controller.navigate("/missing");
  expect(authApplied()).toBe(false);
});

test("a hash link to the committed page is not fetched", async () => {
  const { controller, fetched } = createController(50);
  await controller.navigate("/docs");
  await controller.navigate("/docs#install");
  expect(fetched).toEqual(["/docs"]);
  expect(window.location.hash).toBe("#install");
  expect(controller.getSnapshot().href).toBe("/docs");
});

test("navigating to the current URL replaces its history entry instead of stacking one", async () => {
  const { controller } = createController(50);
  controller.adoptHistoryEntry();
  const before = history.length;
  await controller.navigate("/docs");
  await controller.navigate("/docs");
  await controller.navigate("/docs");
  expect(history.length - before).toBe(1);
  expect(window.location.pathname).toBe("/docs");
});

test("a prefetched redirect does not take a cache slot from a reusable page", async () => {
  const { controller, fetched } = createController(2);
  controller.configure({
    basePath: "",
    defaultStaleTime: 30_000,
    maxCacheSize: 2,
    resolvePending: () => Promise.resolve(undefined),
    fetchPage: ({ href }) => {
      fetched.push(href);
      return Promise.resolve(
        href === "/old"
          ? { kind: "redirect", href: "/new" }
          : { kind: "page", reusable: () => true, state: { data: { href }, match: null } }
      );
    },
  });
  controller.prefetch("/a", undefined);
  controller.prefetch("/old", undefined);
  await Bun.sleep(0);
  controller.prefetch("/b", undefined);
  await controller.navigate("/a");
  expect(fetched).toEqual(["/a", "/old", "/b"]);
});

test("Sync and context invalidations and HMR refreshes never keep a layout", async () => {
  const kept: (string[] | undefined)[] = [];
  const fresh = { generation: 0, loadedAt: Date.now(), staleTime: 60_000 };
  const controller = new NavigationController({
    config: {
      basePath: "",
      defaultStaleTime: 30_000,
      fetchPage: ({ generation, href, keep }) => {
        kept.push(keep?.tokens);
        return Promise.resolve({
          kind: "page",
          reusable: () => true,
          state: {
            data: { href },
            layoutStamps: { layout: { ...fresh, generation } },
            match: null,
          },
        });
      },
      maxCacheSize: 50,
      resolvePending: () => Promise.resolve(undefined),
    },
    initial: {
      href: "/",
      isNavigating: false,
      resetVersion: 0,
      state: { data: {}, layoutStamps: { layout: fresh }, match: null },
    },
    optimistic: createOptimisticRuntime({
      basePath: "",
      onResponse: () => undefined,
      snapshot: () => ({ href: "/", loaded: true, pattern: "/" }),
    }),
  });

  await controller.navigate("/a");
  controller.invalidateQueries(() => false);
  await controller.navigate("/b");
  await controller.navigate("/c");
  controller.invalidateContext();
  await controller.navigate("/d");
  await controller.refresh({ hmrRefresh: true });

  expect(kept).toEqual([["layout"], undefined, ["layout"], undefined, undefined]);
});

test("a refresh stays at the fragment, and rejects without leaving the page when it fails", async () => {
  const { controller } = createController(50);
  await controller.navigate("/a");
  history.replaceState(history.state, "", "/a#details");
  await controller.refresh();
  expect(window.location.hash).toBe("#details");
  expect(controller.getSnapshot().href).toBe("/a");

  controller.configure({
    basePath: "",
    defaultStaleTime: 30_000,
    fetchPage: () => Promise.resolve({ kind: "hardNavigate", reason: "network-error" }),
    maxCacheSize: 50,
    resolvePending: () => Promise.resolve(undefined),
  });
  await expect(controller.refresh()).rejects.toThrow("/a could not be refreshed: network-error");

  controller.configure({
    basePath: "",
    defaultStaleTime: 30_000,
    fetchPage: ({ href }) =>
      Promise.resolve(
        href === "/a"
          ? { href: "/b", kind: "redirect" }
          : { kind: "hardNavigate", reason: "server-error" }
      ),
    maxCacheSize: 50,
    resolvePending: () => Promise.resolve(undefined),
  });
  await expect(controller.refresh()).rejects.toThrow("/a could not be refreshed: server-error");
  expect(controller.getSnapshot()).toMatchObject({
    href: "/a",
    isNavigating: false,
    state: { data: { href: "/a" } },
  });
  expect(window.location.hash).toBe("#details");
});

test("a refresh a guard refuses leaves the page for the document that explains it", async () => {
  const { controller } = createController(50);
  await controller.navigate("/private");
  controller.configure({
    basePath: "",
    defaultStaleTime: 30_000,
    fetchPage: () => Promise.resolve({ kind: "hardNavigate", reason: "unexpected-response" }),
    maxCacheSize: 50,
    resolvePending: () => Promise.resolve(undefined),
  });
  await expect(controller.refresh()).resolves.toBeUndefined();
});
