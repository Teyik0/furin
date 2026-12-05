import { expect, test } from "bun:test";
import { createBoundaryChangeDetector } from "../../../src/server/dev/runtime.ts";

const ROUTE = "/app/src/pages/index.tsx";

test("a route edited while the server starts rediscovers boundaries on its first save", () => {
  // Discovery read the startup source; the edit landed before the first save event.
  const sources = new Map([[ROUTE, "loader uses Counter"]]);
  const boundariesChanged = createBoundaryChangeDetector((path) => sources.get(path));

  expect(boundariesChanged([ROUTE], new Set([ROUTE]))).toBe(true);
});

test("a save that keeps a route's fingerprint skips rediscovery", () => {
  const sources = new Map([[ROUTE, "view uses Counter"]]);
  const boundariesChanged = createBoundaryChangeDetector((path) => sources.get(path));
  boundariesChanged([ROUTE], new Set([ROUTE]));

  expect(boundariesChanged([ROUTE], new Set([ROUTE]))).toBe(false);
  sources.set(ROUTE, "loader uses Counter");
  expect(boundariesChanged([ROUTE], new Set([ROUTE]))).toBe(true);
});
