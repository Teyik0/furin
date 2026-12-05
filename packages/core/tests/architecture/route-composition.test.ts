import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Glob } from "bun";

const SRC = resolve(import.meta.dir, "../../src");
const tsxTranspiler = new Bun.Transpiler({ loader: "tsx" });
const tsTranspiler = new Bun.Transpiler({ loader: "ts" });
const PREFIXED_ELYSIA_RE = /new Elysia\(\{\s*prefix\b/;
const ADAPT_ROUTE_RE = /\badaptDefined(Layout|Page)\(/;

/** Source files whose code (comments stripped) matches `pattern`. */
function filesMatching(pattern: RegExp): string[] {
  return [...new Glob("**/*.{ts,tsx}").scanSync({ cwd: SRC })]
    .filter((file) => {
      const transpiler = file.endsWith(".tsx") ? tsxTranspiler : tsTranspiler;
      return pattern.test(transpiler.transformSync(readFileSync(`${SRC}/${file}`, "utf8")));
    })
    .map((file) => file.replaceAll("\\", "/"))
    .toSorted();
}

// Production (through the generated registry) and development once composed
// their own Elysia route trees, and route chains had three builders: they
// drifted apart. Each now has one implementation.
test("only composeRouteTree() mounts route files under their prefixes", () => {
  expect(filesMatching(PREFIXED_ELYSIA_RE)).toEqual(["server/router/compose.ts"]);
});

test("only buildRouteChain() and adaptRootLayout() adapt route exports", () => {
  expect(filesMatching(ADAPT_ROUTE_RE)).toEqual(["server/router/defined-route.ts"]);
});
