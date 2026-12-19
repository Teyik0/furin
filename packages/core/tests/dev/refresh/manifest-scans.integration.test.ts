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
  app = await listen();
  const origin = `http://localhost:${app.server?.port}`;
  await fetch(origin);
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
    // A late file event makes the watcher check the same save once more, with one scan of its own.
    expect(scans).toBeWithin(1, 3);
  } finally {
    readdir.mockRestore();
  }
}, 30_000);
