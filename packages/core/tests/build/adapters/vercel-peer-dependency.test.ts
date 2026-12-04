import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { runProcess } from "../../support/process.ts";

test("the Vercel adapter without @vercel/functions installed says how to install it", async () => {
  const result = await runProcess(
    ["bun", resolve(import.meta.dir, "vercel-without-functions.scenario.ts")],
    { cwd: import.meta.dir, timeoutMs: 10_000 }
  );

  expect(result.stdout.trim()).toBe(
    "[furin] The Vercel adapter needs @vercel/functions. Install it with `bun add @vercel/functions`."
  );
});
