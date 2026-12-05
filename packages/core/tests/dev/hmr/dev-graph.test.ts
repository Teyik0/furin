import { expect, spyOn, test } from "bun:test";
// biome-ignore lint/performance/noNamespaceImport: a spy on the default export misses named imports.
import * as fsModule from "node:fs";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DevGraph, resolveDevSourceImports } from "../../../src/server/dev/graph.ts";
import { runProcess } from "../../support/process.ts";

interface TestSnapshot {
  value: string;
}

test("legacy graph registries release unowned graphs after a hot upgrade", async () => {
  const proc = await runProcess(
    [
      "bun",
      "-e",
      `
import { expect } from "bun:test";
import { DevGraph, developmentGraphs } from "./src/server/dev/graph.ts";
function releaseGraph() {
  const graph = new DevGraph(null);
  Reflect.set(globalThis, Symbol.for("@teyik0/furin/development-graphs"), new Map([["legacy", graph]]));
  expect(developmentGraphs()).toContain(graph);
  return new WeakRef(graph);
}
const released = releaseGraph();
for (let attempt = 0; attempt < 5; attempt++) {
  await Bun.sleep(0);
  Bun.gc(true);
}
expect(released.deref()).toBeUndefined();
expect(developmentGraphs()).toHaveLength(0);
`,
    ],
    { cwd: resolve(import.meta.dir, "../../.."), timeoutMs: 14_000 }
  );
  expect(proc.stderr).not.toContain("error:");
  expect(proc.exitCode).toBe(0);
});

test("discovers relative imports with a custom file extension", () => {
  const page = join(import.meta.dir, "page.tsx");
  const { imports } = resolveDevSourceImports(
    'import Content from "./article.content";',
    page,
    "tsx"
  );
  expect(imports).toEqual([join(import.meta.dir, "article.content").replaceAll("\\", "/")]);
});

test("tracks local sources without treating runtime builtins as source files", () => {
  const { imports } = resolveDevSourceImports(
    'import { file } from "bun"; import { readFile } from "node:fs"; import Content from "./article.content";',
    join(import.meta.dir, "page.tsx"),
    "tsx"
  );
  expect(imports).toEqual([join(import.meta.dir, "article.content").replaceAll("\\", "/")]);
});

test("maps a JavaScript import specifier to its TypeScript source", () => {
  const directory = mkdtempSync(join(tmpdir(), "furin-graph-import-"));
  try {
    writeFileSync(join(directory, "helper.ts"), "export const value = 1;");
    const { imports } = resolveDevSourceImports(
      'import { value } from "./helper.js";',
      join(directory, "page.tsx"),
      "tsx"
    );
    expect(imports.map((path) => realpathSync(path))).toEqual([
      realpathSync(join(directory, "helper.ts")),
    ]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("DevGraph atomically versions snapshots, modules, state, and events", async () => {
  const graph = new DevGraph<TestSnapshot>({ value: "initial" });
  const imports: string[] = [];
  const importModule = (specifier: string): Promise<{ specifier: string }> => {
    imports.push(specifier);
    return Promise.resolve({ specifier });
  };

  const first = await graph.importModule("/app/page.tsx", "source-v1", importModule);
  const cached = await graph.importModule("/app/page.tsx", "source-v1", importModule);
  graph.commit({ value: "compiled" });
  const updated = await graph.importModule("/app/page.tsx", "source-v2", importModule);
  const firstRevision = graph.sourceVersion("/missing/page.tsx");
  const stableRevision = graph.sourceVersion("/missing/page.tsx");

  expect(first).toBe(cached);
  expect(updated).not.toBe(first);
  expect(imports).toHaveLength(2);
  expect(graph.snapshot).toEqual({ value: "compiled" });
  expect(graph.revision).toBe(1);
  expect([firstRevision, stableRevision]).toEqual(["1", "1"]);

  const stateKey = Symbol("loader-cache");
  const cache = graph.state(stateKey, () => new Map<string, number>());
  cache.set("route", 1);
  expect(graph.state(stateKey, () => new Map())).toBe(cache);

  graph.recordImports("/app/page.tsx", ["/app/component.tsx"]);
  graph.recordImports("/app/component.tsx", ["/app/helper.ts"]);
  expect(graph.importChain("/app/page.tsx", "/app/helper.ts")).toEqual([
    "/app/page.tsx",
    "/app/component.tsx",
    "/app/helper.ts",
  ]);
  graph.recordImports("C:\\app\\page.tsx", ["C:\\app\\component.tsx"]);
  expect(graph.importChain("C:/app/page.tsx", "C:/app/component.tsx")).toEqual([
    "C:/app/page.tsx",
    "C:/app/component.tsx",
  ]);
  expect(graph.dependsOn("C:/app/page.tsx", "C:\\app\\component.tsx")).toBe(true);

  graph.publishError({
    cause: "dependency failed",
    column: 12,
    file: "src/page.tsx",
    importChain: ["src/page.tsx", "src/component.tsx"],
    line: 7,
    message: "render failed",
    phase: "render",
    route: "/",
    stack: "Error: render failed",
  });

  expect(graph.events.map((event) => event.type)).toEqual(["ready", "error"]);
  expect(graph.events.every((event) => event.revision === 1)).toBe(true);
  expect(graph.metrics).toEqual({
    events: 2,
    modules: 1,
    revision: 1,
  });
});

test("DevGraph does not republish an unchanged unresolved error", () => {
  const graph = new DevGraph<null>(null);
  const error = {
    cause: null,
    column: null,
    file: "src/pages/index.tsx",
    importChain: ["src/pages/index.tsx"],
    line: null,
    message: "broken",
    phase: "transform" as const,
    route: "/",
    stack: null,
  };

  const first = graph.publishError(error);
  const duplicate = graph.publishError(error);

  expect(duplicate).toBe(first);
  expect(graph.events).toHaveLength(1);
});

test("DevGraph clears stale source errors before a new transform", () => {
  const graph = new DevGraph<null>(null);
  graph.recordSourceError("Unexpected token", {
    column: 4,
    file: "C:\\app\\component.tsx",
    line: 8,
  });

  expect(graph.sourceError("Unexpected token", "C:/app/component.tsx")).toEqual({
    column: 4,
    file: "C:/app/component.tsx",
    line: 8,
  });

  graph.clearSourceErrors("C:/app/component.tsx");

  expect(graph.sourceError("Unexpected token", "C:/app/component.tsx")).toBeUndefined();
});

test("DevGraph versions an entry when a transitive dependency changes", () => {
  const directory = mkdtempSync(join(tmpdir(), "furin-dev-graph-"));
  const entryPath = join(directory, "page.tsx");
  const dependencyPath = join(directory, "component.tsx");
  writeFileSync(entryPath, "export const page = true;\n");
  writeFileSync(dependencyPath, "export const value = 1;\n");
  const graph = new DevGraph<null>(null);
  graph.recordImports(entryPath, [dependencyPath]);

  try {
    const first = graph.sourceVersion(entryPath);
    writeFileSync(dependencyPath, "export const value = 22;\n");
    const second = graph.sourceVersion(entryPath);

    expect(first).toBe("1");
    expect(second).toBe("2");
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("DevGraph stats each source once when it records a new module's imports", () => {
  const directory = mkdtempSync(join(tmpdir(), "furin-dev-graph-"));
  // A route that reaches a deep import chain, like a package barrel.
  const paths = Array.from({ length: 20 }, (_, index) => join(directory, `module-${index}.tsx`));
  for (const path of paths) {
    writeFileSync(path, "export {};\n");
  }
  const graph = new DevGraph<null>(null);
  // Each importer versions its imports before they load and record theirs.
  graph.sourceVersion(paths[0] as string);
  for (const [index, path] of paths.slice(0, -1).entries()) {
    graph.recordImports(path, [paths[index + 1] as string]);
    graph.sourceVersion(paths[index + 1] as string);
  }
  const statSync = spyOn(fsModule, "statSync");

  try {
    graph.recordImports(paths.at(-1) as string, []);

    expect(statSync.mock.calls.length).toBeLessThanOrEqual(paths.length);
  } finally {
    statSync.mockRestore();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("DevGraph listeners cannot interrupt a snapshot commit", () => {
  const graph = new DevGraph({ value: "initial" });
  let received = false;
  graph.subscribe(0, undefined, () => {
    throw new Error("socket closed");
  });
  graph.subscribe(0, undefined, () => {
    received = true;
  });

  expect(() => graph.commit({ value: "ready" })).not.toThrow();
  expect(graph.snapshot).toEqual({ value: "ready" });
  expect(received).toBe(true);
});

test("an edited module re-versions every importer, whichever runtime scope requests it", async () => {
  const proc = await runProcess(
    [
      "bun",
      "-e",
      `
import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInstance, enterRequestScope, registerInstance } from "./src/server/instance.ts";
import { devGraph } from "./src/server/dev/graph.ts";
import { transformDevSource } from "./src/server/dev-page-plugin.ts";
import { routeModuleSourceVersion } from "./src/server/router/source-version.ts";

const directory = mkdtempSync(join(tmpdir(), "furin-module-version-"));
const chatPath = join(directory, "chat.tsx");
const layoutPath = join(directory, "layout.tsx");
const pagePath = join(directory, "page.tsx");
writeFileSync(chatPath, "export const ChatContext = 1;\\n");
writeFileSync(layoutPath, 'import { ChatContext } from "./chat";\\nexport const layout = ChatContext;\\n');
writeFileSync(pagePath, 'import { ChatContext } from "./chat";\\nexport const page = ChatContext;\\n');

// The app's graph exists before any module loads, as with furin() at startup.
const instance = registerInstance(createInstance("", directory));
devGraph(instance).commit({ render: () => new Response(), root: { path: join(directory, "root.tsx") }, routes: [{ path: pagePath }] });
const options = { rewriteBareImports: false, rewriteRelativeImports: false };
transformDevSource(await Bun.file(layoutPath).text(), layoutPath, options);
transformDevSource(await Bun.file(pagePath).text(), pagePath, options);
const inScope = (path) =>
  enterRequestScope(instance, new Request("http://localhost/"), () => routeModuleSourceVersion(path));

try {
  const before = { chat: inScope(chatPath), layout: routeModuleSourceVersion(layoutPath), page: inScope(pagePath) };
  writeFileSync(chatPath, "export const ChatContext = 22;\\n");
  const after = {
    chat: routeModuleSourceVersion(chatPath),
    chatInScope: inScope(chatPath),
    layout: routeModuleSourceVersion(layoutPath),
    layoutInScope: inScope(layoutPath),
    page: inScope(pagePath),
  };

  expect(after.chat).not.toBe(before.chat);
  expect(after.chatInScope).toBe(after.chat);
  expect(after.layout).not.toBe(before.layout);
  expect(after.layoutInScope).toBe(after.layout);
  expect(after.page).not.toBe(before.page);
} finally {
  rmSync(directory, { force: true, recursive: true });
}
`,
    ],
    { cwd: resolve(import.meta.dir, "../../.."), timeoutMs: 14_000 }
  );
  expect(proc.stderr).not.toContain("error:");
  expect(proc.exitCode).toBe(0);
});
