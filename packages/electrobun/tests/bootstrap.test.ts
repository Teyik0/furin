import { expect, setSystemTime, test } from "bun:test";
import { createBootstrap, issueBootstrap } from "../src/bootstrap";

const origin = "http://127.0.0.1:4100";

function setup() {
  const bootstrap = createBootstrap("key", () => origin);
  const redeem = (url: string, headers: { [name: string]: string } = {}, peer = "127.0.0.1") =>
    bootstrap.redeem(new Request(url, { headers }), peer);
  const cookieOf = (response: Response | undefined) =>
    response?.headers.get("set-cookie")?.split(";")[0] ?? "";
  const request = (cookie: string, headers: { [name: string]: string } = {}) =>
    bootstrap.guard(new Request(`${origin}/api`, { headers: { cookie, ...headers } }));
  return { bootstrap, redeem, cookieOf, request };
}

test("a window URL keeps the destination fragment", () => {
  const { bootstrap, redeem } = setup();
  const response = redeem(bootstrap.issue(new URL("/docs?tab=1#install", origin), "window"));
  expect(response?.status).toBe(303);
  expect(response?.headers.get("location")).toBe(`${origin}/docs?tab=1#install`);
});

test("a window URL never redirects off the app origin", () => {
  const { bootstrap, redeem } = setup();
  const response = redeem(bootstrap.issue(new URL("/.//evil.example/x", origin), "window"));
  expect(new URL(response?.headers.get("location") ?? "").origin).toBe(origin);
});

test("a shell-minted URL is redeemed by the backend holding the same key", () => {
  const { redeem } = setup();
  expect(redeem(issueBootstrap("key", origin, new URL("/", origin), "window"))?.status).toBe(303);
  expect(redeem(issueBootstrap("other", origin, new URL("/", origin), "window"))?.status).toBe(403);
});

test("a destination on another origin or with credentials is never issued", () => {
  const { bootstrap } = setup();
  expect(() => bootstrap.issue(new URL("http://evil.example/"), "window")).toThrow("app origin");
  expect(() => bootstrap.issue(new URL("http://user:pass@127.0.0.1:4100/"), "window")).toThrow(
    "app origin"
  );
});

test.each([
  ["origin", "https://evil.test"],
  ["referer", "https://evil.test/page"],
  ["x-forwarded-for", "10.0.0.1"],
])("a window URL rejects a foreign %s header", (name, value) => {
  const { bootstrap, redeem } = setup();
  expect(redeem(bootstrap.issue(new URL("/", origin), "window"), { [name]: value })?.status).toBe(
    403
  );
});

test("a window URL is only redeemed by a local peer", () => {
  const { bootstrap, redeem } = setup();
  expect(redeem(bootstrap.issue(new URL("/", origin), "window"), {}, "10.0.0.7")?.status).toBe(403);
});

test("a window URL redeems once and never after close", () => {
  const { bootstrap, redeem } = setup();
  const url = bootstrap.issue(new URL("/", origin), "window");
  expect(redeem(url)?.status).toBe(303);
  expect(redeem(url)?.status).toBe(410);
  const fresh = bootstrap.issue(new URL("/", origin), "window");
  bootstrap.close();
  expect(redeem(fresh)?.status).toBe(410);
});

test("every bootstrap URL expires after a minute", () => {
  const { bootstrap, redeem } = setup();
  const window = bootstrap.issue(new URL("/", origin), "window");
  const browser = bootstrap.issue(new URL("/", origin), "browser");
  setSystemTime(Date.now() + 61_000);
  try {
    expect(redeem(window)?.status).toBe(410);
    expect(redeem(browser)?.status).toBe(410);
  } finally {
    setSystemTime();
  }
});

test("a browser URL grants its own session, never the window's credential", () => {
  const { bootstrap, redeem, cookieOf, request } = setup();
  const browser = cookieOf(redeem(bootstrap.issue(new URL("/", origin), "browser")));
  const other = cookieOf(redeem(bootstrap.issue(new URL("/", origin), "browser")));
  expect(browser).not.toBe(bootstrap.cookie);
  expect(browser).not.toBe(other);
  expect(browser.split("=")[0]).toBe(bootstrap.session.name);
  expect(request(browser)).toBeUndefined();
  expect(request(bootstrap.cookie)).toBeUndefined();
});

test("a browser session ends after 30 idle minutes, and when the app quits", () => {
  const { bootstrap, redeem, cookieOf, request } = setup();
  const idle = cookieOf(redeem(bootstrap.issue(new URL("/", origin), "browser")));
  const active = cookieOf(redeem(bootstrap.issue(new URL("/", origin), "browser")));
  const start = Date.now();
  try {
    setSystemTime(start + 20 * 60_000);
    expect(request(active)).toBeUndefined();
    setSystemTime(start + 40 * 60_000);
    expect(request(idle)?.status).toBe(403);
    expect(request(active)).toBeUndefined();
    bootstrap.close();
    expect(request(active)?.status).toBe(403);
    expect(request(bootstrap.cookie)).toBeUndefined();
  } finally {
    setSystemTime();
  }
});

test("a session cookie does not authorize another loopback port's browser requests", () => {
  const { bootstrap, request } = setup();
  const denied: { [key: string]: string }[] = [
    { referer: "http://127.0.0.1:12346/page" },
    { "sec-fetch-site": "same-site" },
    { referer: "http://127.0.0.1:12346/page", "sec-fetch-site": "same-site" },
    { origin: "https://evil.example" },
  ];
  for (const headers of denied) {
    expect(request(bootstrap.cookie, headers)?.status).toBe(403);
  }
  expect(request("")?.status).toBe(403);
});

test("same-origin browser and headerless capability requests remain authorized", () => {
  const { bootstrap, request } = setup();
  const allowed: { [key: string]: string }[] = [
    {},
    { referer: `${origin}/page`, "sec-fetch-site": "same-origin" },
    { origin, upgrade: "websocket" },
    { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
  ];
  for (const headers of allowed) {
    expect(request(bootstrap.cookie, headers)).toBeUndefined();
  }
});
