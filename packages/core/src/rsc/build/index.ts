import { fileURLToPath } from "node:url";
import { PRODUCTION_DEFINE, runBunBuild } from "../../build/bun-build.ts";
import { isomorphicTransformPlugin } from "../../plugin/transform-isomorphic.ts";
import { assertInstalledRscVersions } from "../version.ts";
import { environmentGuardPlugin } from "./environment.ts";
import { flightLoaderPlugin } from "./flight-loader.ts";

/** Builds the isolated Flight codec the bundled runtime loads as `server-codec.js` next to itself. */
export async function buildFlightCodec(
  outDir: string,
  userPlugins: Bun.BunPlugin[] | undefined
): Promise<void> {
  await assertInstalledRscVersions();
  const codecResult = await runBunBuild({
    conditions: ["react-server"],
    define: PRODUCTION_DEFINE,
    entrypoints: [fileURLToPath(import.meta.resolve("../server-codec.ts"))],
    format: "esm",
    naming: "server-codec.js",
    outdir: outDir,
    plugins: [
      ...(userPlugins ?? []),
      flightLoaderPlugin(),
      isomorphicTransformPlugin("server"),
      environmentGuardPlugin("rsc"),
    ],
    target: "bun",
  });
  if (!codecResult.success) {
    throw new Error(
      `[furin] Flight codec build failed.\n${codecResult.logs.map((log) => log.message).join("\n")}`
    );
  }
}
