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

function runtimeImports(file: string): string[] {
  const transpiler = new Bun.Transpiler({ loader: file.endsWith(".tsx") ? "tsx" : "ts" });
  return transpiler.scanImports(readFileSync(file, "utf8")).map((entry) => entry.path);
}

function runtimeEdges(file: string): string[] {
  return runtimeImports(file)
    .filter((specifier) => specifier.startsWith("."))
    .map((specifier) => resolveSpecifier(file, specifier))
    .filter((target): target is string => target !== undefined);
}

function runtimeGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const rel of new Glob("{client,shared}/**/*.{ts,tsx}").scanSync({ cwd: SRC })) {
    const file = resolve(SRC, rel);
    graph.set(file, runtimeEdges(file));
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

// react-dom/client reads the DOM once, when it is first imported: an app test
// that imports a hook before installing its DOM would get a broken React.
test("@teyik0/furin/client and its internal entry do not load react-dom/client", () => {
  const seen = new Set<string>();
  const pending = [resolve(SRC, "client.ts"), resolve(SRC, "client/internal.ts")];
  const importers: string[] = [];
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    if (runtimeImports(file).includes("react-dom/client")) {
      importers.push(relative(SRC, file));
    }
    pending.push(...runtimeEdges(file));
  }
  expect(importers).toEqual([]);
});
