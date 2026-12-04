/**
 * Creates the Vercel adapter in a process where `@vercel/functions` is not
 * installed, and prints the error a user would see.
 */
import { plugin } from "bun";

plugin({
  name: "vercel-functions-not-installed",
  setup(build) {
    build.onResolve({ filter: /^@vercel\/functions$/ }, ({ path }) => {
      throw new Error(`Cannot find package '${path}'`);
    });
  },
});

const { vercel } = await import("../../../src/adapter/vercel.ts");
try {
  vercel({});
} catch (error) {
  console.log(error instanceof Error ? error.message : String(error));
}
