import { expect, spyOn, test } from "bun:test";
// biome-ignore lint/performance/noNamespaceImport: a spy on the default export misses named imports.
import * as fsModule from "node:fs";
import nodeFs, {
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { registerDevRouteTopologyWatcher } from "../../../src/plugin/dev-routes.ts";
import {
  createRouteConfigReporter,
  scaffoldEmptyRoutes,
} from "../../../src/plugin/route-config.ts";
import { routeSourcePaths } from "../../../src/plugin/route-tree.ts";
import { DevDiagnosticStore } from "../../../src/server/dev/diagnostics.ts";

// Saves in this file change the size of the source: a same-size write can land in
// the NTFS clock tick of the first one, which leaves the file's signature unchanged.
async function waitForCount(readCount: () => number, expected: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (readCount() < expected) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${expected} topology changes`);
    }
    // biome-ignore lint/performance/noAwaitInLoops: bounded polling waits for a native fs event
    await Bun.sleep(10);
  }
}

test("the dev topology watcher reloads only when the route set changes", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  mkdirSync(pagesDir, { recursive: true });
  writeFileSync(join(pagesDir, "index.ts"), "export const route = 1;\n");

  const topologies: string[][] = [];
  const touchedSources: string[][] = [];
  let touchedRouteFiles = 0;
  const instance = { pagesDir, prefix: "", style: "tanstack" as const };
  const watcher = registerDevRouteTopologyWatcher({
    instance,
    onRouteFilesTouched: (sourcePaths) => {
      touchedRouteFiles += 1;
      touchedSources.push([...sourcePaths]);
    },
    onTopologyChange: () => {
      const paths = routeSourcePaths(instance).map((path) => relative(pagesDir, path));
      topologies.push(paths);
    },
  });

  try {
    writeFileSync(join(pagesDir, "index.ts"), "export const route = 20;\n");
    await waitForCount(() => touchedRouteFiles, 1);
    expect(topologies).toHaveLength(0);
    expect(touchedSources[0]).toContain(join(pagesDir, "index.ts").replaceAll("\\", "/"));

    await Bun.sleep(80);
    expect(touchedRouteFiles).toBe(1);

    const nestedDir = join(pagesDir, "boards");
    mkdirSync(nestedDir);
    writeFileSync(join(nestedDir, "[id].ts"), "export const route = 1;\n");
    await waitForCount(() => topologies.length, 1);

    expect(topologies[0]).toContain(join("boards", "[id].ts"));
    await Bun.sleep(80);
    expect(touchedRouteFiles).toBe(1);

    rmSync(join(nestedDir, "[id].ts"));
    await waitForCount(() => topologies.length, 2);
    expect(topologies[1]).toEqual(["index.ts"]);
  } finally {
    watcher.close();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("a saved route file scans the pages tree once for every reader of the save", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-scan-count-"));
  const pagesDir = join(projectRoot, "src/pages");
  mkdirSync(pagesDir, { recursive: true });
  writeFileSync(join(pagesDir, "index.ts"), "export const route = 1;\n");
  const instance = { pagesDir, prefix: "", style: "tanstack" as const };
  const reportRouteConfig = createRouteConfigReporter(instance, new DevDiagnosticStore());
  let touched = 0;
  const watcher = registerDevRouteTopologyWatcher({
    instance,
    // The dev runtime's readers of a save, as `server/dev/runtime.ts` wires them.
    onRouteFilesTouched: () => {
      scaffoldEmptyRoutes(instance);
      reportRouteConfig();
      touched += 1;
    },
    onTopologyChange: () => undefined,
  });
  await watcher.refresh();
  const readdir = spyOn(fsModule, "readdirSync");
  const pagesScans = () =>
    readdir.mock.calls.filter(([directory]) => String(directory) === pagesDir.replaceAll("\\", "/"))
      .length;
  try {
    writeFileSync(join(pagesDir, "index.ts"), "export const route = 20;\n");
    await watcher.refresh();
    expect(touched).toBe(1);
    expect(pagesScans()).toBe(1);
  } finally {
    readdir.mockRestore();
    watcher.close();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("the dev topology watcher reports changed sources with POSIX separators", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-posix-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  const routePath = join(pagesDir, "items/[id].ts");
  mkdirSync(dirname(routePath), { recursive: true });
  writeFileSync(routePath, "export const route = 1;\n");
  const listeners: Array<(event: string, filename: string) => void> = [];
  const watchSpy = spyOn(fsModule, "watch").mockImplementation(((
    _directory: string,
    _options: { recursive: boolean },
    listener: (event: string, filename: string) => void
  ) => {
    listeners.push(listener);
    return { close: () => undefined, unref: () => undefined };
  }) as unknown as typeof fsModule.watch);

  const touchedSources: string[][] = [];
  const watcher = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    onRouteFilesTouched: (sourcePaths) => {
      touchedSources.push([...sourcePaths]);
    },
    onTopologyChange: () => undefined,
  });

  try {
    writeFileSync(routePath, "export const route = 22;\n");
    // A recursive watcher on Windows names the file relative to the pages
    // directory with backslashes.
    for (const listener of listeners) {
      listener("change", "items\\[id].ts");
    }
    await watcher.refresh();
    expect(touchedSources).toEqual([[routePath.replaceAll("\\", "/")]]);
  } finally {
    watcher.close();
    watchSpy.mockRestore();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("a reloaded server mount replaces its watcher without letting stale cleanup stop it", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-reload-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  mkdirSync(pagesDir, { recursive: true });
  writeFileSync(join(pagesDir, "index.ts"), "export const route = 1;\n");
  const server = {};
  let staleChanges = 0;
  let currentChanges = 0;
  const previous = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    owner: { app: server, prefix: "/admin" },
    onTopologyChange: () => {
      staleChanges += 1;
    },
  });
  const current = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    owner: { app: server, prefix: "/admin" },
    onTopologyChange: () => {
      currentChanges += 1;
    },
  });
  try {
    writeFileSync(join(pagesDir, "added.ts"), "export const route = 20;\n");
    await current.refresh();
    await previous.refresh();
    expect(currentChanges).toBe(1);
    expect(staleChanges).toBe(0);
    previous.close();
    writeFileSync(join(pagesDir, "later.ts"), "export const route = 3;\n");
    await current.refresh();
    expect(currentChanges).toBe(2);
    expect(staleChanges).toBe(0);
  } finally {
    previous.close();
    current.close();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("the dev topology watcher observes transitive route dependencies", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-dependency-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  mkdirSync(pagesDir, { recursive: true });
  writeFileSync(join(projectRoot, "package.json"), "{}\n");
  const helperPath = join(projectRoot, "src/lib/helper.ts");
  mkdirSync(join(projectRoot, "src/lib"), { recursive: true });
  writeFileSync(helperPath, 'export const value = "one";\n');
  writeFileSync(
    join(pagesDir, "index.ts"),
    'import { value } from "../lib/helper.ts";\nexport const route = value;\n'
  );

  let touchedRouteFiles = 0;
  const watcher = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    onRouteFilesTouched: () => {
      touchedRouteFiles += 1;
    },
    onTopologyChange: () => undefined,
  });

  try {
    writeFileSync(helperPath, 'export const value = "two";\n');
    const changedAt = new Date(Date.now() + 1000);
    utimesSync(helperPath, changedAt, changedAt);
    await waitForCount(() => touchedRouteFiles, 1);
    expect(touchedRouteFiles).toBe(1);
  } finally {
    watcher.close();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("the dev topology watcher skips installed packages but follows linked project sources", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-package-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  const vendorDir = join(projectRoot, "node_modules/vendor");
  const linkedDir = join(projectRoot, "src/linked");
  mkdirSync(pagesDir, { recursive: true });
  mkdirSync(vendorDir, { recursive: true });
  mkdirSync(linkedDir, { recursive: true });
  writeFileSync(join(projectRoot, "package.json"), "{}\n");
  writeFileSync(join(vendorDir, "package.json"), '{"main":"index.ts"}\n');
  writeFileSync(join(vendorDir, "index.ts"), 'export const vendor = "one";\n');
  writeFileSync(join(linkedDir, "package.json"), '{"main":"index.ts"}\n');
  writeFileSync(join(linkedDir, "index.ts"), 'export const linked = "one";\n');
  symlinkSync(
    linkedDir,
    join(projectRoot, "node_modules/linked"),
    process.platform === "win32" ? "junction" : "dir"
  );
  writeFileSync(
    join(pagesDir, "index.ts"),
    'import "vendor";\nimport "linked";\nexport const route = 1;\n'
  );

  const touchedSources: string[][] = [];
  const watcher = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    onRouteFilesTouched: (sourcePaths) => {
      touchedSources.push([...sourcePaths]);
    },
    onTopologyChange: () => undefined,
  });

  try {
    const linkedPath = join(linkedDir, "index.ts");
    expect(realpathSync.native(Bun.resolveSync("linked", pagesDir))).toBe(
      realpathSync.native(linkedPath)
    );
    await Bun.sleep(100);
    const vendorPath = join(vendorDir, "index.ts");
    writeFileSync(vendorPath, 'export const vendor = "two";\n');
    utimesSync(vendorPath, new Date(Date.now() + 1000), new Date(Date.now() + 1000));
    await Bun.sleep(150);
    expect(touchedSources).toHaveLength(0);

    writeFileSync(linkedPath, 'export const linked = "two";\n');
    utimesSync(linkedPath, new Date(Date.now() + 1000), new Date(Date.now() + 1000));
    try {
      await waitForCount(() => touchedSources.length, 1);
    } catch (error) {
      await watcher.refresh();
      throw new Error(
        touchedSources.length === 0
          ? "Linked source is absent from the route dependency graph"
          : "Linked source is tracked, but its filesystem event was missed",
        { cause: error }
      );
    }
    expect(touchedSources[0]).toContain(realpathSync.native(linkedPath).replaceAll("\\", "/"));
  } finally {
    watcher.close();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("the dev topology watcher reports source transform errors", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-transform-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  mkdirSync(pagesDir, { recursive: true });
  const routePath = join(pagesDir, "index.ts");
  writeFileSync(routePath, "export const route = 1;\n");

  const sourceErrors: Array<{ error: unknown; sourcePath: string }> = [];
  let touchedRouteFiles = 0;
  const watcher = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    onRouteFilesTouched: () => {
      touchedRouteFiles += 1;
    },
    onSourceError: (error, sourcePath) => {
      sourceErrors.push({ error, sourcePath });
    },
    onTopologyChange: () => undefined,
  });

  try {
    writeFileSync(routePath, "export const route = 20;\n");
    await waitForCount(() => touchedRouteFiles, 1);
    writeFileSync(routePath, "export const route = ;\n");
    await waitForCount(() => sourceErrors.length, 1);

    expect(sourceErrors[0]?.sourcePath).toBe(routePath);
    expect(sourceErrors[0]?.error).toBeInstanceOf(Error);
  } finally {
    watcher.close();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("the dev topology watcher can refresh before the filesystem debounce", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-eager-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  mkdirSync(pagesDir, { recursive: true });
  const routePath = join(pagesDir, "index.ts");
  writeFileSync(routePath, "export const route = 1;\n");

  let touchedRouteFiles = 0;
  const watcher = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    onRouteFilesTouched: () => {
      touchedRouteFiles += 1;
    },
    onTopologyChange: () => undefined,
  });

  try {
    writeFileSync(routePath, "export const route = 20;\n");
    const changedAt = new Date(Date.now() + 1000);
    utimesSync(routePath, changedAt, changedAt);

    await watcher.refresh();

    expect(touchedRouteFiles).toBe(1);
  } finally {
    watcher.close();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("the dev topology watcher keeps an edit saved while a refresh is running", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-overlap-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  mkdirSync(pagesDir, { recursive: true });
  const routePath = join(pagesDir, "index.ts");
  writeFileSync(routePath, "export const route = 1;\n");

  let touchedRouteFiles = 0;
  const watcher = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    onRouteFilesTouched: () => {
      touchedRouteFiles += 1;
      if (touchedRouteFiles === 1) {
        // A second save (e.g. format-on-save) lands before this refresh ends.
        writeFileSync(routePath, "export const route = 'formatted';\n");
        const changedAt = new Date(Date.now() + 2000);
        utimesSync(routePath, changedAt, changedAt);
      }
    },
    onTopologyChange: () => undefined,
  });

  try {
    writeFileSync(routePath, "export const route = 20;\n");
    const changedAt = new Date(Date.now() + 1000);
    utimesSync(routePath, changedAt, changedAt);

    await watcher.refresh();
    await watcher.refresh();

    expect(touchedRouteFiles).toBe(2);
  } finally {
    watcher.close();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("the dev topology watcher picks up a save that lands as a refresh ends", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-late-save-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  mkdirSync(pagesDir, { recursive: true });
  const routePath = join(pagesDir, "index.ts");
  writeFileSync(routePath, "export const route = 1;\n");
  // The save's fs event reaches the replaced watcher and is dropped (inotify):
  // watchers that never fire make that loss deterministic.
  const watchSpy = spyOn(nodeFs, "watch").mockImplementation(
    () => ({ close: () => undefined, unref: () => undefined }) as unknown as FSWatcher
  );

  let touchedRouteFiles = 0;
  const watcher = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    onRouteFilesTouched: () => {
      touchedRouteFiles += 1;
      if (touchedRouteFiles === 1) {
        writeFileSync(routePath, "export const route = 'saved';\n");
        const changedAt = new Date(Date.now() + 2000);
        utimesSync(routePath, changedAt, changedAt);
      }
    },
    onTopologyChange: () => undefined,
  });

  try {
    writeFileSync(routePath, "export const route = 20;\n");
    const changedAt = new Date(Date.now() + 1000);
    utimesSync(routePath, changedAt, changedAt);

    await watcher.refresh();

    expect(touchedRouteFiles).toBe(2);
  } finally {
    watcher.close();
    watchSpy.mockRestore();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test("the dev topology watcher migrates state retained across a soft reload", async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-legacy-watch-"));
  const pagesDir = join(projectRoot, "src/pages");
  mkdirSync(pagesDir, { recursive: true });
  writeFileSync(join(pagesDir, "index.ts"), "export const route = 1;\n");
  const watcher = registerDevRouteTopologyWatcher({
    instance: { pagesDir, prefix: "", style: "tanstack" as const },
    onTopologyChange: () => undefined,
  });

  try {
    const registry = Reflect.get(globalThis, Symbol.for("@teyik0/furin/dev-route-watchers"));
    if (!(registry instanceof Map)) {
      throw new Error("Expected the global development watcher registry");
    }
    const states = [...registry.values()] as Array<{
      changedSources?: Set<string>;
      instance?: { pagesDir?: string };
    }>;
    const state = states.find((candidate) => candidate.instance?.pagesDir === pagesDir);
    if (!state) {
      throw new Error("Expected retained development watcher state");
    }
    Reflect.deleteProperty(state, "changedSources");

    await watcher.refresh();

    expect(state.changedSources).toBeInstanceOf(Set);
  } finally {
    watcher.close();
    rmSync(projectRoot, { force: true, recursive: true });
  }
});

test.serial(
  "the dev topology watcher reports a route error and retries reconciliation",
  async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), "furin-route-error-watch-"));
    const pagesDir = join(projectRoot, "src/pages");
    mkdirSync(pagesDir, { recursive: true });
    const routePath = join(pagesDir, "index.ts");
    writeFileSync(routePath, "export const route = 1;\n");

    let attempts = 0;
    const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
    const watcher = registerDevRouteTopologyWatcher({
      instance: { pagesDir, prefix: "", style: "tanstack" as const },
      onRouteFilesTouched: () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error(`${routePath}: use a static layout route reference`);
        }
      },
      onTopologyChange: () => undefined,
    });

    try {
      writeFileSync(routePath, "export const route = 20;\n");
      await waitForCount(() => attempts, 2);

      expect(errorSpy).toHaveBeenCalledWith(
        "[furin] Failed to refresh route topology",
        expect.objectContaining({ message: `${routePath}: use a static layout route reference` })
      );
    } finally {
      watcher.close();
      errorSpy.mockRestore();
      rmSync(projectRoot, { force: true, recursive: true });
    }
  }
);
