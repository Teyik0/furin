import { expect, test } from "bun:test";
import { resolveRemoteSync } from "../../../src/server/sync/config.ts";

test("a remote Sync URL keeps its path and drops trailing slashes", () => {
  expect(resolveRemoteSync({ remote: "/api/_furin/sync/" })).toEqual({
    transport: "sse",
    url: "/api/_furin/sync",
  });
  expect(resolveRemoteSync({ remote: "https://api.example.com/" }).url).toBe(
    "https://api.example.com"
  );
  // An API mounted at the root of the app origin: endpoints are `/events` and `/changes`.
  expect(resolveRemoteSync({ remote: "/" }).url).toBe("");
});

test.each([
  "https://api.example.com/_furin/sync?tenant=a",
  "/api/_furin/sync#events",
  "//api.example.com/_furin/sync",
  "ws://api.example.com/_furin/sync",
  "api/_furin/sync",
])("a remote Sync URL the endpoints cannot be appended to is rejected: %s", (remote) => {
  expect(() => resolveRemoteSync({ remote })).toThrow("sync.remote must be");
});

test("polling needs an interval of at least one second", () => {
  expect(() => resolveRemoteSync({ interval: 500, remote: "/sync", transport: "poll" })).toThrow(
    "sync.interval must be at least 1000 ms"
  );
});
