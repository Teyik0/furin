/**
 * Runs request-key inference in a process where `typescript` is not
 * installed, and prints the error a user would see.
 */
import { plugin } from "bun";
import { resolve } from "node:path";

plugin({
  name: "typescript-not-installed",
  setup(build) {
    build.onResolve({ filter: /^typescript(\/|$)/ }, ({ path }) => {
      throw new Error(`Cannot find package '${path}'`);
    });
  },
});

const { extractRequestLoaderKeys } = await import("../../src/build/request-keys.ts");
try {
  await extractRequestLoaderKeys([resolve(import.meta.dir, "request-keys.fixture.tsx")]);
} catch (error) {
  console.log(error instanceof Error ? error.message : String(error));
}
