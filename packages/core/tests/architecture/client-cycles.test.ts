import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { Glob } from "bun";

/**
 * A runtime import cycle works only while every back-edge is read at call
 * time: one top-level `const` on the cycle throws a temporal-dead-zone error,
 * and Bun HMR invalidates the whole cycle at once. Type-only imports are
 * elided by `scanImports`, so only real edges count.
 */

const SRC = resolve(import.meta.dir, "../../src");

function resolveSpecifier(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier);
  return [`${base}.ts`, `${base}.tsx`, base, `${base}/index.ts`, `${base}/index.tsx`].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile()
  );
}

function runtimeGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const rel of new Glob("{client,shared}/**/*.{ts,tsx}").scanSync({ cwd: SRC })) {
    const file = resolve(SRC, rel);
    const transpiler = new Bun.Transpiler({ loader: file.endsWith(".tsx") ? "tsx" : "ts" });
    const edges = transpiler
      .scanImports(readFileSync(file, "utf8"))
      .filter((entry) => entry.path.startsWith("."))
      .map((entry) => resolveSpecifier(file, entry.path))
      .filter((target): target is string => target !== undefined);
    graph.set(file, edges);
  }
  return graph;
}

function findCycle(graph: Map<string, string[]>): string[] | undefined {
  const done = new Set<string>();
  const stack: string[] = [];
  const visit = (file: string): string[] | undefined => {
    const index = stack.indexOf(file);
    if (index !== -1) {
      return [...stack.slice(index), file];
    }
    if (done.has(file)) {
      return;
    }
    stack.push(file);
    for (const target of graph.get(file) ?? []) {
      const cycle = visit(target);
      if (cycle) {
        return cycle;
      }
    }
    stack.pop();
    done.add(file);
  };
  for (const file of graph.keys()) {
    const cycle = visit(file);
    if (cycle) {
      return cycle;
    }
  }
}

test("client and shared modules have no runtime import cycle", () => {
  const cycle = findCycle(runtimeGraph())?.map((file) => relative(SRC, file));
  expect(cycle).toBeUndefined();
});
