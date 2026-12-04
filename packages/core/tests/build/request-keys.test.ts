import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { extractRequestLoaderKeys } from "../../src/build/request-keys.ts";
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

test("a requestLoader without TypeScript installed says how to install it", async () => {
  const result = await runProcess(
    ["bun", resolve(import.meta.dir, "request-keys-without-typescript.scenario.ts")],
    { cwd: import.meta.dir, timeoutMs: 10_000 }
  );

  expect(result.stdout.trim()).toBe(
    "[furin] requestLoader needs TypeScript to infer its field names. Install it with `bun add -d typescript@~7.0.2`."
  );
});
