import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { FlightRenderSession } from "./flight-drain.ts";
import type { HooksDispatcherSlot } from "./server-codec.ts";
import { assertInstalledRscVersions } from "./version.ts";

export interface ServerCodec {
  cache: <TArgs extends unknown[], TResult>(
    fn: (...args: TArgs) => TResult
  ) => (...args: TArgs) => TResult;
  renderFlight: (model: unknown, signal: AbortSignal | undefined) => FlightRenderSession;
  shareHooksDispatcher: (appInternals: HooksDispatcherSlot) => void;
}

export function resolveConfiguredCodecPath(configuredPath: string | undefined): string | undefined {
  if (configuredPath === undefined || configuredPath.trim() === "") {
    return;
  }
  const codecPath = isAbsolute(configuredPath) ? configuredPath : resolve(configuredPath);
  return existsSync(codecPath) ? codecPath : undefined;
}

/** Builds the codec from source. Production bundles replace this module with `load-codec.production.ts`. */
export async function importServerCodec(mode: "development" | "production"): Promise<ServerCodec> {
  const configuredCodecPath = resolveConfiguredCodecPath(process.env.FURIN_RSC_CODEC_PATH);
  if (configuredCodecPath !== undefined) {
    return import(pathToFileURL(configuredCodecPath).href);
  }
  const sourcePath = join(import.meta.dir, "server-codec.ts");
  if (!existsSync(sourcePath)) {
    throw new Error(
      "[furin/rsc] The isolated Flight codec artifact is missing. Rebuild the application with the Furin Bun adapter."
    );
  }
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
    return await import(pathToFileURL(output.path).href);
  } finally {
    rmSync(outdir, { force: true, recursive: true });
  }
}
