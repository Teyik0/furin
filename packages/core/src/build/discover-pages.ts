import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { frameworkSourceModule } from "../adapter/runtime-build.ts";
import type { FurinPlugin } from "../config.ts";
import type { RouteRegistrySnapshot } from "../plugin/route-registry.ts";
import type { RouteInstanceSpec } from "../plugin/route-tree.ts";
import {
  type DiscoveryPluginRequest,
  discoveryPlugins,
  RESOLVE_REQUEST_SUFFIX,
} from "./discovery-plugins.ts";
import type { BuildRoot, BuildRoute } from "./route-metadata.ts";
import { ensureDir } from "./shared.ts";

export interface DiscoveredApp extends RouteInstanceSpec {
  root: BuildRoot;
  routeRegistry: RouteRegistrySnapshot;
  routes: BuildRoute[];
}

/** Await process exit, not just its result: native import-time handles must be closed before AOT. */
export async function discoverPages(
  apps: RouteInstanceSpec[],
  rootDir: string,
  plugins: FurinPlugin[]
): Promise<DiscoveredApp[]> {
  const runtime = await discoveryPlugins(plugins);
  const buildDir = join(rootDir, ".furin/build");
  ensureDir(buildDir);
  const directory = mkdtempSync(join(buildDir, "discovery-"));
  const resultPath = join(directory, "pages.json");
  const child = Bun.spawn(
    [
      process.execPath,
      frameworkSourceModule("build/discover-pages-process.ts"),
      JSON.stringify({ apps, hooks: runtime.hooks, resultPath }),
    ],
    {
      cwd: rootDir,
      env: { ...process.env, NODE_ENV: "production" },
      serialization: "advanced",
      async ipc(request: DiscoveryPluginRequest, subprocess) {
        const response = await runtime.respond(request);
        if (subprocess.exitCode === null) {
          subprocess.send(response);
        }
      },
      stderr: "pipe",
      stdout: "pipe",
    }
  );
  // Synchronous onResolve requests arrive as files (see discover-pages-process.ts).
  const answered = new Set<string>();
  const answerResolveRequests = () => {
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(RESOLVE_REQUEST_SUFFIX) || answered.has(name)) {
        continue;
      }
      answered.add(name);
      const requestPath = join(directory, name);
      const request = deserialize(readFileSync(requestPath)) as DiscoveryPluginRequest;
      unlinkSync(requestPath);
      runtime.respond(request).then((response) => {
        if (child.exitCode !== null) {
          return;
        }
        const responsePath = requestPath.slice(0, -RESOLVE_REQUEST_SUFFIX.length);
        writeFileSync(`${responsePath}.tmp`, serialize(response));
        renameSync(`${responsePath}.tmp`, responsePath);
      });
    }
  };
  const watcher = watch(directory, answerResolveRequests);
  // A request written before the watcher started has no event.
  answerResolveRequests();
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) {
      throw new Error(`[furin] Route discovery failed:\n${stderr}\n${stdout}`);
    }
    return JSON.parse(readFileSync(resultPath, "utf8")) as DiscoveredApp[];
  } finally {
    watcher.close();
    rmSync(directory, { force: true, recursive: true });
  }
}
