import "../../setup/global.ts";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { prepareRouteStyles, ROUTE_STYLES_ID } from "../../../src/client/router/route-styles.ts";
import { installDom, resetDomState, uninstallDom } from "../../support/dom.ts";

beforeEach(() => {
  installDom();
  resetDomState();
});

afterEach(async () => {
  await uninstallDom();
});

function setRouteStyles(routeStyles: Record<string, string[]>): void {
  const script = document.createElement("script");
  script.type = "application/json";
  script.id = ROUTE_STYLES_ID;
  script.textContent = JSON.stringify(routeStyles);
  document.body.append(script);
}

test("a stylesheet that failed is dropped so the next visit retries it", async () => {
  setRouteStyles({ "/login": ["/_client/auth.css"] });

  await prepareRouteStyles("/login");

  expect(document.head.querySelectorAll('link[href="/_client/auth.css"]')).toHaveLength(0);
});

test("a stylesheet still loading for an earlier navigation is awaited again", async () => {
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
  const { happyDOM } = window as unknown as {
    happyDOM: { settings: { disableCSSFileLoading: boolean } };
  };
  happyDOM.settings.disableCSSFileLoading = false;
  setRouteStyles({ "/login": [`${server.url.origin}/auth.css`] });

  let settled = false;
  prepareRouteStyles("/login");
  const second = prepareRouteStyles("/login").then(() => {
    settled = true;
  });
  await Bun.sleep(10);
  expect(settled).toBe(false);

  release.resolve();
  await second;
  expect(document.head.querySelectorAll("link")).toHaveLength(1);
});

test("a stylesheet that never loads stops holding the navigation and applies once it arrives", async () => {
  const stalled = Promise.withResolvers<void>();
  using server = Bun.serve({
    fetch: async () => {
      await stalled.promise;
      return new Response(".auth{}", {
        headers: { "access-control-allow-origin": "*", "content-type": "text/css" },
      });
    },
    port: 0,
  });
  const { happyDOM } = window as unknown as {
    happyDOM: { settings: { disableCSSFileLoading: boolean } };
  };
  happyDOM.settings.disableCSSFileLoading = false;
  const href = `${server.url.origin}/auth.css`;
  setRouteStyles({ "/login": [href] });
  jest.useFakeTimers();
  try {
    const prepared = prepareRouteStyles("/login");
    jest.advanceTimersByTime(3000);
    const apply = await prepared;
    apply();
    expect(document.head.querySelector(`link[href="${href}"]`)?.getAttribute("media")).toBeNull();
  } finally {
    jest.useRealTimers();
    stalled.resolve();
  }
});
