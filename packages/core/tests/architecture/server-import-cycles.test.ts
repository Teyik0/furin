import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { Glob } from "bun";

const SHEBANG = /^#!.*/;
const SOURCE_FILE = /\.tsx?$/;
const SRC = resolve(import.meta.dir, "../../src");
const tsxTranspiler = new Bun.Transpiler({ loader: "tsx" });
const tsTranspiler = new Bun.Transpiler({ loader: "ts" });

function resolveRelative(from: string, specifier: string): string | undefined {
  const base = resolve(dirname(from), specifier);
  return [base, `${base}.ts`, `${base}.tsx`].find(
    (candidate) => candidate.startsWith(SRC) && existsSync(candidate) && SOURCE_FILE.test(candidate)
  );
}

/** Runtime-only edges (`import type` is elided), so a cycle here can hit a TDZ at load time. */
function runtimeGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const file of new Glob("server/**/*.{ts,tsx}").scanSync({ cwd: SRC, absolute: true })) {
    const edges = (file.endsWith(".tsx") ? tsxTranspiler : tsTranspiler)
      .scanImports(readFileSync(file, "utf8").replace(SHEBANG, ""))
      .flatMap(({ path }) => (path.startsWith(".") ? [resolveRelative(file, path) ?? []] : []))
      .flat();
    graph.set(file, edges);
  }
  return graph;
}

test("server modules have no runtime import cycle", () => {
  const graph = runtimeGraph();
  const state = new Map<string, "done" | "open">();
  const cycles: string[] = [];
  const stack: string[] = [];
  const visit = (file: string): void => {
    state.set(file, "open");
    stack.push(file);
    for (const next of graph.get(file) ?? []) {
      if (state.get(next) === "open") {
        cycles.push(
          [...stack.slice(stack.indexOf(next)), next]
            .map((path) => relative(SRC, path))
            .join(" -> ")
        );
      } else if (!state.has(next)) {
        visit(next);
      }
    }
    stack.pop();
    state.set(file, "done");
  };
  for (const file of graph.keys()) {
    if (!state.has(file)) {
      visit(file);
    }
  }
  expect(cycles).toEqual([]);
});
