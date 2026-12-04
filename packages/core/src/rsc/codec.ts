import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { isProductionBuild } from "../shared/production-build.ts";
import { markClientModules } from "./client-references.ts";
import { drainFlight, type FlightRenderSession } from "./flight-drain.ts";
import type { RscRenderOperation } from "./render-error.ts";
import type { HooksDispatcherSlot } from "./server-codec.ts";
import { assertInstalledRscVersions } from "./version.ts";

interface ServerCodec {
  cache: <TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult
  ) => (...args: TArgs) => TResult;
  renderFlight: (model: unknown, signal: AbortSignal | undefined) => FlightRenderSession;
  shareHooksDispatcher: (appInternals: HooksDispatcherSlot) => void;
}

const serverCodecPromises = new Map<"development" | "production", Promise<ServerCodec>>();

export function resolveConfiguredCodecPath(configuredPath: string | undefined): string | undefined {
  if (configuredPath === undefined || configuredPath.trim() === "") {
    return;
  }
  const codecPath = isAbsolute(configuredPath) ? configuredPath : resolve(configuredPath);
  return existsSync(codecPath) ? codecPath : undefined;
}

export function resolveBuiltCodecPath(
  moduleDir: string,
  executablePath: string | undefined
): string | undefined {
  const candidates = [join(moduleDir, "server-codec.js")];
  if (executablePath !== undefined && executablePath.trim() !== "") {
    candidates.push(join(dirname(executablePath), "server-codec.js"));
  }
  return candidates.find((candidate) => existsSync(candidate));
}

let activeCodec: ServerCodec | undefined;

/** The codec of the current Flight render: its React implements `cache()`. */
export function getActiveServerCodec(): ServerCodec | undefined {
  return activeCodec;
}

async function importServerCodec(path: string): Promise<ServerCodec> {
  const codec = (await import(pathToFileURL(path).href)) as ServerCodec;
  codec.shareHooksDispatcher(
    Reflect.get(React, "__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE")
  );
  return codec;
}

function loadServerCodec(): Promise<ServerCodec> {
  const mode = isProductionBuild() ? "production" : "development";
  const existing = serverCodecPromises.get(mode);
  if (existing !== undefined) {
    return existing;
  }

  const codecPromise = (async () => {
    const configuredCodecPath = resolveConfiguredCodecPath(process.env.FURIN_RSC_CODEC_PATH);
    if (configuredCodecPath !== undefined) {
      return importServerCodec(configuredCodecPath);
    }
    const builtCodecPath = resolveBuiltCodecPath(import.meta.dir, process.execPath);
    if (builtCodecPath !== undefined) {
      return importServerCodec(builtCodecPath);
    }
    const sourcePath = join(import.meta.dir, "server-codec.ts");
    if (!existsSync(sourcePath)) {
      throw new Error(
        "[furin/rsc] The isolated Flight codec artifact is missing. Rebuild the application with the Furin Bun adapter."
      );
    }
    // Build-time only: compiled servers load the prebuilt codec above.
    await assertInstalledRscVersions();
    const { flightLoaderPlugin } = await import("./build/flight-loader.ts");
    // The single-file codec is evaluated once imported, so its directory can go.
    const outdir = mkdtempSync(join(tmpdir(), "furin-rsc-"));
    try {
      const result = await Bun.build({
        conditions: ["react-server"],
        define: { "process.env.NODE_ENV": JSON.stringify(mode) },
        entrypoints: [sourcePath],
        format: "esm",
        minify: false,
        outdir,
        plugins: [flightLoaderPlugin()],
        sourcemap: "none",
        target: "bun",
      });
      if (!result.success || result.outputs.length !== 1) {
        const details = result.logs.map((log) => log.message).join("\n");
        throw new Error(`[furin/rsc] Failed to build the isolated RSC codec graph.\n${details}`);
      }
      const [output] = result.outputs;
      if (output === undefined) {
        throw new Error("[furin/rsc] Isolated RSC codec build produced no output.");
      }
      return await importServerCodec(output.path);
    } finally {
      rmSync(outdir, { force: true, recursive: true });
    }
  })();

  serverCodecPromises.set(mode, codecPromise);
  return codecPromise;
}

export async function encodeFlight(
  model: unknown,
  signal: AbortSignal | undefined,
  operation: RscRenderOperation
): Promise<Uint8Array> {
  const codec = await loadServerCodec();
  activeCodec = codec;
  markClientModules();
  return drainFlight(codec.renderFlight(model, signal), operation);
}
