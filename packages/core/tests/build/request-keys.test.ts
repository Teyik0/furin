import { expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  annotateLoaderKeys,
  extractLoaderKeys,
  extractRequestLoaderKeys,
} from "../../src/build/request-keys.ts";
import { scanPages } from "../../src/server/router/discovery.ts";
import { runProcess } from "../support/process.ts";

test("infers private field names from an async loader with a helper and spread", async () => {
  const file = resolve(import.meta.dir, "request-keys.fixture.tsx");
  const keys = await extractRequestLoaderKeys([file]);
  expect(keys.get(file)).toEqual(["permissions", "user"]);
});

test("infers private field names from a reexported route", async () => {
  const file = resolve(import.meta.dir, "request-keys-reexport.fixture.tsx");
  const keys = await extractRequestLoaderKeys([file]);
  expect(keys.get(file)).toEqual(["permissions", "user"]);
});

test("without TypeScript installed a requestLoader says how to install it and layout loaders stay unannotated", async () => {
  const result = await runProcess(
    ["bun", resolve(import.meta.dir, "request-keys-without-typescript.scenario.ts")],
    { cwd: import.meta.dir, timeoutMs: 10_000 }
  );

  expect(result.stdout.trim().split("\n")).toEqual([
    "[furin] requestLoader needs TypeScript to infer its field names. Install it with `bun add -d typescript@^7.0.2`.",
    "0",
  ]);
});

test("infers the public field names a loader may return, through defer()", async () => {
  const file = resolve(import.meta.dir, "loader-keys.fixture.tsx");
  const keys = await extractLoaderKeys([file]);
  expect(keys.get(file)).toEqual(["stats", "user"]);
});

test("reports no key set for a loader without finite keys", async () => {
  const file = resolve(import.meta.dir, "loader-keys-open.fixture.tsx");
  const keys = await extractLoaderKeys([file]);
  expect(keys.get(file)).toBeNull();
});

test("records the fields each layout loader of a nested route may return", async () => {
  const { routes } = await scanPages({
    pagesDir: resolve(import.meta.dir, "../fixtures/pages/loader-keys"),
    prefix: "",
    style: "tanstack",
  });
  await annotateLoaderKeys(routes);
  const dashboard = routes.find((route) => route.pattern === "/dashboard");
  expect(dashboard?.loaderKeysByLoader).toEqual([["user"], ["org"], []]);
});
