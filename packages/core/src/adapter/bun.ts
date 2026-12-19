import { existsSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { runBunBuild } from "../build/bun-build.ts";
import { PRERENDER_SNAPSHOT_FILE } from "../build/entry-template.ts";
import {
  movePrivateServerSourceMaps,
  privateServerSourceMapDir,
} from "../build/private-server-sourcemaps.ts";
import { toPosixPath } from "../build/shared.ts";
import type { TargetBuildManifest } from "../build/types.ts";
import { FLIGHT_CODEC_FILE } from "../rsc/build/index.ts";
import { clientDirNameForPrefix } from "../shared/prefix.ts";
import { frameworkSourceModule } from "./runtime-build.ts";
import type { AdapterBuildOutput, FurinAdapter } from "./types.ts";

const RUNTIME_MODULE = frameworkSourceModule("adapter/bun/server.ts");
const APP_RUNTIME_MODULE = frameworkSourceModule("adapter/bun/app.ts");

export type BunCompileMode = "server" | "embed";
export interface BunCompileOptions {
  /** Compile to machine code ahead of time: no JIT nor bytecode. Needs Bun 1.5. */
  aot?: boolean;
  /** `server` keeps assets on disk beside the executable, `embed` puts them in it. */
  mode: BunCompileMode;
  /** Remove the Bun and Node.js APIs the application never uses. Needs Bun 1.5. */
  trim?: boolean;
}
/** `server` emits a listening `server.js`, `app` an importable, inert `app.js`. */
export type BunOutput = "app" | "server";

function compiledServerFilename(platform: NodeJS.Platform): string {
  return platform === "win32" ? "server.exe" : "server";
}

/**
 * Turns the JavaScript server bundle into a standalone executable. The bundle
 * already has its prerender snapshot and Flight codec, which this pass inlines.
 */
async function compileExecutable(
  output: AdapterBuildOutput,
  { aot = false, mode, trim = false }: BunCompileOptions,
  manifest: TargetBuildManifest
): Promise<void> {
  const { apps, buildRoot, server } = output;
  const filename = compiledServerFilename(process.platform);
  const publicDir = join(server.dir, "public");
  const embedded =
    mode === "embed"
      ? [...apps.map((app) => app.clientDir), ...(existsSync(publicDir) ? [publicDir] : [])]
      : undefined;
  // AOT stack frames already point into the server bundle, whose private maps exist.
  // An external map here would also drop function sources from the executable. Elysia reads
  // them to match each route with its AOT build: it would compile routes again or answer 500.
  const sourceMaps = output.serverSourceMaps && !aot;
  const build = await runBunBuild({
    bytecode: !aot,
    compile: {
      aot,
      assets: embedded,
      // Off by default with `aot`: both executables read the same runtime environment.
      autoloadDotenv: true,
      outfile: join(server.dir, filename),
      trim,
    },
    entrypoints: [join(server.dir, server.entry)],
    format: "esm",
    minify: true,
    sourcemap: sourceMaps ? "external" : "none",
    splitting: true,
    target: "bun",
  });
  if (sourceMaps) {
    movePrivateServerSourceMaps(
      server.dir,
      privateServerSourceMapDir(buildRoot, "bun"),
      build.outputs.filter((entry) => entry.kind === "sourcemap").map((entry) => entry.path)
    );
  }
  for (const file of [...server.files, PRERENDER_SNAPSHOT_FILE, FLIGHT_CODEC_FILE]) {
    rmSync(join(server.dir, file), { force: true });
  }
  manifest.serverPath = toPosixPath(join(manifest.targetDir, filename));
  console.log(`[furin] Server binary: ${join(server.dir, filename)}`);
  if (mode === "embed") {
    for (const app of apps) {
      rmSync(join(server.dir, clientDirNameForPrefix(app.prefix)), {
        force: true,
        recursive: true,
      });
    }
    rmSync(publicDir, { force: true, recursive: true });
    manifest.clientDir = null;
    manifest.templatePath = null;
  }
}

/**
 * Bun server bundle, optionally compiled into an executable. Requests reach
 * `Bun.serve()`, Furin serves assets and caches public pages itself.
 */
export function bun(
  compile: BunCompileMode | BunCompileOptions | undefined,
  bunOutput: BunOutput | undefined
): FurinAdapter {
  const isApp = bunOutput === "app";
  const executable = typeof compile === "string" ? { mode: compile } : compile;
  if (isApp && executable !== undefined) {
    throw new Error("[furin] Bun app output cannot be combined with compile.");
  }
  // Older versions ignore both options and would silently emit a regular executable.
  if ((executable?.aot || executable?.trim) && Bun.semver.order(Bun.version, "1.5.0") < 0) {
    throw new Error(
      `[furin] bun.compile.aot and bun.compile.trim need Bun 1.5.0 or later; this build runs on ${Bun.version}.`
    );
  }
  return {
    capabilities: {
      assets: executable?.mode === "embed" ? "embedded" : "filesystem",
      publicCache: "framework",
      websocket: true,
    },
    name: "bun",
    async onBuildComplete(output) {
      const targetDir = toPosixPath(relative(output.rootDir, output.server.dir));
      const manifest: TargetBuildManifest = {
        buildId: output.buildId,
        clientDir: toPosixPath(join(targetDir, "client")),
        generatedAt: new Date().toISOString(),
        serverPath: toPosixPath(join(targetDir, output.server.entry)),
        targetDir,
        templatePath: toPosixPath(join(targetDir, "client", "index.html")),
      };
      if (isApp) {
        manifest.appPath = manifest.serverPath as string;
        manifest.serverPath = null;
        console.log(`[furin] Application bundle: ${manifest.appPath}`);
        return manifest;
      }
      if (executable === undefined) {
        console.log(`[furin] Server bundle: ${manifest.serverPath}`);
        return manifest;
      }
      await compileExecutable(output, executable, manifest);
      return manifest;
    },
    runtimeModule: isApp ? APP_RUNTIME_MODULE : RUNTIME_MODULE,
  };
}
