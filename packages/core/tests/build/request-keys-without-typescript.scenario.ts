/**
 * Runs loader-key inference in a process where `typescript` is not
 * installed: prints the error a requestLoader user would see, then how many
 * layout loaders got a key set.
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

const { extractLoaderKeys, extractRequestLoaderKeys } = await import("../../src/build/request-keys.ts");
try {
  await extractRequestLoaderKeys([resolve(import.meta.dir, "request-keys.fixture.tsx")]);
} catch (error) {
  console.log(error instanceof Error ? error.message : String(error));
}
console.log((await extractLoaderKeys([resolve(import.meta.dir, "loader-keys.fixture.tsx")])).size);
