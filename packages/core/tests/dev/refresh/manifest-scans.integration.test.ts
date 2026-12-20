import { afterAll, expect, spyOn, test } from "bun:test";
// biome-ignore lint/performance/noNamespaceImport: a spy on the default export misses named imports.
import * as fsModule from "node:fs";
import { join, resolve } from "node:path";
import { Elysia } from "elysia";
import { createTmpApp, writeAppFile } from "../../support/app-fixtures.ts";

const { furin } = await import("../../../src/furin");
const { __setDevMode } = await import("../../../src/server/runtime-env");

const tmpApp = createTmpApp("cli-app");
const pagesDir = join(tmpApp.path, "src/pages");

async function listen() {
  const cwd = process.cwd();
  process.chdir(tmpApp.path);
  try {
    return new Elysia().use(await furin({ pagesDir, style: "tanstack" })).listen(0);
  } finally {
    process.chdir(cwd);
  }
}

let app: Awaited<ReturnType<typeof listen>> | undefined;

afterAll(async () => {
  await app?.stop(true);
  tmpApp.cleanup();
});

// The topology watcher and the readers the runtime runs for a save
// (scaffolding, discovery, route types, route-config report) share one walk.
test("a dev save scans the pages directory once for the watcher and the runtime", async () => {
  __setDevMode(true);
  // The request below starts the refresh. A late file event would start another one.
  const { watch } = fsModule;
  const watcher = spyOn(fsModule, "watch").mockImplementation(((
    path: fsModule.PathLike,
    options: fsModule.WatchOptions
  ) => watch(path, options, () => undefined)) as typeof watch);
  app = await listen();
  const origin = `http://localhost:${app.server?.port}`;
  await fetch(origin);
  // The watcher reconciles once, 25 ms after startup. This later timer fires after that scan.
  await Bun.sleep(50);
  const { readdirSync } = fsModule;
  let scans = 0;
  const readdir = spyOn(fsModule, "readdirSync").mockImplementation(((
    path: fsModule.PathLike,
    options: { withFileTypes: true }
  ) => {
    if (resolve(String(path)) === resolve(pagesDir)) {
      scans += 1;
    }
    return readdirSync(path, options);
  }) as typeof readdirSync);
  try {
    const page = (await Bun.file(join(pagesDir, "index.tsx")).text()).replace("Home", "Saved");
    writeAppFile(tmpApp.path, "src/pages/index.tsx", page);
    // The HMR data request waits for the save's refresh before it answers.
    await fetch(`${origin}/?_furin=data`, { headers: { "x-furin-hmr-refresh": "1" } });
    expect(scans).toBe(1);
  } finally {
    readdir.mockRestore();
    watcher.mockRestore();
  }
}, 30_000);
