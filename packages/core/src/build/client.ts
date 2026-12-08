import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createClientStripPlugin } from "../plugin/client-plugin.ts";
import { createRoutesPlugin } from "../plugin/route-registry.ts";
import { discoverClientBoundaries } from "../rsc/build/discover.ts";
import type { BuildRouteInput } from "./route-metadata.ts";
import { PRODUCTION_DEFINE, runBunBuild } from "./bun-build.ts";
import { generateClientReferenceEntry, generateProductionHydrateEntry } from "./hydrate";
import {
  type ClientPreloadManifest,
  routeModules,
  routeStylesheets,
  writeClientPreloadManifest,
} from "./preload-manifest.ts";
import { writeBuildMetafile } from "./shared";
import type { BuildClientOptions, BunBuildAliasConfig } from "./types";
import { createVirtualBuildEntry } from "./virtual-entry.ts";

// Within Furin's browser build only the router imports evlog.
const CLIENT_DIST_DIR = `${join(dirname(dirname(fileURLToPath(import.meta.resolve("@teyik0/furin")))), "dist")}${sep}`;

export interface BuildClientResult {
  /** Public paths of every CSS chunk a page links, e.g. `["/_client/chunk-abc.css"]` */
  cssChunks: string[];
  /** Public path of the JS entry chunk, e.g. `/_client/chunk-abc.js` */
  entryChunk: string;
  /** Stylesheets every page links: the CSS the root layout statically imports. */
  entryStyles: string[];
  /** Chunk URLs to modulepreload per route and per `clientModule()`. */
  preloadManifest: ClientPreloadManifest;
  /** Route pattern → stylesheets of its page, layouts and boundaries (see `routeStylesheets`). */
  routeStyles: Record<string, string[]>;
}

function realPathOf(input: string): string {
  const path = resolve(input);
  return existsSync(path) ? realpathSync(path) : path;
}

/**
 * Inputs the entry reaches without loading a route module, and among them the
 * stylesheets a JS module imports (the ones `@import` pulls in come along).
 */
function entryInputs(
  metafile: Bun.BuildMetafile,
  entryInput: string,
  routeModulePaths: Set<string>
): { reached: Set<string>; stylesheets: Set<string> } {
  const reached = new Set<string>();
  const stylesheets = new Set<string>();
  const visit = (input: string) => {
    if (reached.has(input)) {
      return;
    }
    reached.add(input);
    const isCss = metafile.inputs[input]?.format === "css";
    for (const imported of metafile.inputs[input]?.imports ?? []) {
      if (imported.kind !== "dynamic-import") {
        if (!isCss && metafile.inputs[imported.path]?.format === "css") {
          stylesheets.add(imported.path);
        }
        visit(imported.path);
      } else if (
        imported.entryPoint !== undefined &&
        !routeModulePaths.has(realPathOf(imported.entryPoint))
      ) {
        // Client boundary loaders: which pages render them is only known at runtime.
        visit(imported.entryPoint);
      }
    }
  };
  visit(entryInput);
  return { reached, stylesheets };
}

/**
 * The entry's stylesheet. Bun's entry CSS bundle also holds every stylesheet
 * reachable through `import()`, i.e. all routes' CSS. When it does, rebuild it
 * from the CSS reached without loading a route; route CSS is linked per route.
 */
async function buildEntryStyles(
  metafile: Bun.BuildMetafile,
  entryOutputPath: string,
  clientDir: string,
  publicPrefix: string,
  plugins: Bun.BunPlugin[],
  routeModulePaths: Set<string>
): Promise<string[]> {
  const entry = Object.entries(metafile.outputs).find(
    ([path]) => basename(path) === basename(entryOutputPath)
  )?.[1];
  if (entry?.entryPoint === undefined || entry.cssBundle === undefined) {
    return [];
  }
  const bundleInputs = Object.keys(metafile.outputs[entry.cssBundle]?.inputs ?? {});
  const { reached, stylesheets } = entryInputs(metafile, entry.entryPoint, routeModulePaths);
  // Bun's order; a plugin-provided stylesheet cannot be re-imported by path.
  const staticCss = bundleInputs.filter((input) => stylesheets.has(input));
  if (
    bundleInputs.every((input) => reached.has(input)) ||
    !staticCss.every((input) => existsSync(resolve(input)))
  ) {
    return [`${publicPrefix}${basename(entry.cssBundle)}`];
  }
  if (staticCss.length === 0) {
    return [];
  }
  const stylesEntry = createVirtualBuildEntry(
    join(dirname(resolve(entry.entryPoint)), `${basename(entry.entryPoint, ".tsx")}-styles.ts`),
    staticCss.map((input) => `import ${JSON.stringify(resolve(input))};`).join("\n"),
    "ts"
  );
  const result = await runBunBuild({
    entrypoints: [stylesEntry.entrypoint],
    files: stylesEntry.files,
    minify: true,
    naming: { asset: "[name]-[hash].[ext]", entry: "[name]-[hash].[ext]" },
    plugins: [stylesEntry.plugin, ...plugins],
    publicPath: publicPrefix,
    target: "browser",
  });
  const cssOutputs = result.outputs.filter((output) => output.path.endsWith(".css"));
  for (const output of cssOutputs) {
    writeFileSync(join(clientDir, basename(output.path)), await output.text());
  }
  return cssOutputs.map((output) => `${publicPrefix}${basename(output.path)}`);
}

/**
 * Builds the production client bundle via Bun.build() using _hydrate.tsx as
 * the JS entrypoint (NOT an HTML entrypoint). Bun produces:
 *   <outDir>/client/chunk-*.js  — code-split bundles
 *   <outDir>/client/chunk-*.css — extracted CSS (if imported)
 *
 * Returns the chunk paths so the caller can compute a `buildId` and write
 * `index.html` with the correct meta tag. Using an HTML entrypoint with
 * code-splitting causes a Bun bug where the output index.html references a
 * leaf chunk instead of the actual entry chunk, preventing React from mounting
 * in production.
 *
 * The output index.html is NOT served to browsers directly. The server reads
 * it as an SSR template, injects the pre-rendered React HTML into
 * <!--ssr-outlet-->, and sends the complete page.
 */
export async function buildClient(
  routes: BuildRouteInput[],
  {
    outDir,
    rootLayout,
    plugins,
    preloadRouteChunks,
    publicPath,
    basePath,
    clientLogging,
    clientDirName,
    i18n,
    metafilePath,
    optimizeImports,
    reactCompiler,
    pages,
    routeRegistry,
  }: BuildClientOptions
): Promise<BuildClientResult> {
  // Per-app client dir so several mounted apps build side by side
  // ("client", "client-admin", …) without clobbering each other.
  const dirName = clientDirName ?? "client";
  const clientDir = join(outDir, dirName);

  if (!existsSync(outDir)) {
    mkdirSync(outDir, { recursive: true });
  }
  if (!existsSync(clientDir)) {
    mkdirSync(clientDir, { recursive: true });
  }

  const boundaries = await discoverClientBoundaries(
    [...new Set([rootLayout, ...routes.flatMap(route => [route.path, ...route.routeChain.flatMap(entry => entry.sourcePath ? [entry.sourcePath] : [])])])], plugins
  );
  // The production bundle registers these exports. Importing them here would
  // reopen application resources in the parent before AOT.
  const hydrateCode =
    generateClientReferenceEntry(boundaries) + generateProductionHydrateEntry(routes, rootLayout, basePath, clientLogging, i18n === true);
  const hydratePath = join(
    outDir,
    dirName === "client" ? "_hydrate.tsx" : `_hydrate-${dirName}.tsx`
  );
  const hydrateEntry = createVirtualBuildEntry(hydratePath, hydrateCode, "tsx");

  console.log("[furin] Building production client bundle…");

  const routerLoggerPlugin: Bun.BunPlugin = {
    name: "furin-client-router-logger",
    setup(build) {
      build.onResolve({ filter: /^evlog$/ }, ({ importer }) => {
        if (importer.startsWith(CLIENT_DIST_DIR)) {
          return { namespace: "furin-client-router-logger", path: "router-logger" };
        }
      });
      build.onLoad({ filter: /.*/, namespace: "furin-client-router-logger" }, () => ({
        contents: "export const log = { warn: console.warn, error: console.error };",
        loader: "js",
      }));
    },
  };

  const clientBuildConfig: BunBuildAliasConfig = {
    // Use the JS file as entrypoint — NOT an HTML file. Bun's HTML bundler
    // with code-splitting incorrectly references a leaf chunk in the output
    // index.html instead of the actual entry chunk, preventing React from
    // mounting. We write index.html ourselves after the build.
    entrypoints: [hydrateEntry.entrypoint],
    files: hydrateEntry.files,
    outdir: clientDir,
    target: "browser",
    env: "FURIN_PUBLIC_*",
    format: "esm",
    splitting: true,
    optimizeImports,
    reactCompiler: reactCompiler ?? true,
    reactCompilerOutputMode: "client",
    minify: true,
    sourcemap: "none",
    // Always on: the preload manifest is derived from the chunk graph.
    metafile: true,
    // Hash the entry point name so it gets immutable caching like chunks.
    // Without this, _hydrate.js keeps the same name across builds and browsers
    // serve stale versions that reference old chunk hashes → dynamic import 404.
    naming: {
      entry: "[name]-[hash].[ext]",
      chunk: "[name]-[hash].[ext]",
    },
    // Absolute public path so SSR template asset URLs resolve on any route.
    // Overridable via the `publicPath` option (e.g. "/furin/_client/" for basePath builds).
    publicPath,
    // Resolve the in-memory entry first. User plugins still run before Furin's
    // transforms for every imported application module, as bunfig's
    // `[serve.static] plugins` do in dev, which uses the same strip plugin.
    plugins: [
      hydrateEntry.plugin,
      ...(plugins ?? []),
      ...(!clientLogging ? [routerLoggerPlugin] : []),
      ...(pages
        ? [createRoutesPlugin({ instances: [{ ...pages, prefix: basePath, routeRegistry }], target: "client" })]
        : []),
      createClientStripPlugin({ mode: "build" }),
    ],
    define: {
      ...Object.fromEntries(
        Object.entries(process.env)
          .filter(([name, value]) => name.startsWith("FURIN_PUBLIC_") && value !== undefined)
          .map(([name, value]) => [`process.env.${name}`, JSON.stringify(value)])
      ),
      ...PRODUCTION_DEFINE,
    },
  };

  const result = await runBunBuild(clientBuildConfig);
  if (result.metafile === undefined) {
    throw new Error("[furin] client build did not produce the requested metafile");
  }
  if (metafilePath !== undefined) {
    writeBuildMetafile(metafilePath, result.metafile, "Client");
  }
  for (const output of result.outputs) {
    console.log(`[furin]   ${output.path} (${(output.size / 1024).toFixed(1)} KB)`);
  }

  // Build index.html (SSR template) with correct chunk references.
  // We derive these from result.outputs rather than letting Bun write the HTML,
  // because Bun's HTML entrypoint + code-splitting produces the wrong entry chunk.
  const entryOutput = result.outputs.find((o) => o.kind === "entry-point");
  const cssOutputs = result.outputs.filter(
    (o) => o.path.endsWith(".css") && !o.path.endsWith(".css.map")
  );
  if (!entryOutput) {
    throw new Error("[furin] client build did not emit entry chunk");
  }

  // Normalise: ensure publicPath ends with exactly one "/".
  // Preserve an empty publicPath ("") as-is so callers that want
  // relative chunk URLs don't get an unintended root-absolute "/".
  let publicPrefix: string;
  if (publicPath === "") {
    publicPrefix = "";
  } else {
    publicPrefix = publicPath.endsWith("/") ? publicPath : `${publicPath}/`;
  }
  const entryChunk = `${publicPrefix}${basename(entryOutput.path)}`;
  const entryStyles = await buildEntryStyles(
    result.metafile,
    entryOutput.path,
    clientDir,
    publicPrefix,
    plugins ?? [],
    routeModules(routes)
  );
  const preloadManifest = writeClientPreloadManifest(
    result.metafile,
    result.outputs.map((output) => output.path),
    entryOutput.path,
    preloadRouteChunks === false ? [] : routes,
    publicPrefix
  );

  const routeStyles = routeStylesheets(result.metafile, routes, entryStyles, publicPrefix);
  const cssChunks = [...new Set([...entryStyles, ...Object.values(routeStyles).flat()])];
  // A CSS bundle no page links, such as Bun's entry bundle once rebuilt, is not shipped.
  for (const output of cssOutputs) {
    if (!cssChunks.includes(`${publicPrefix}${basename(output.path)}`)) {
      unlinkSync(output.path);
    }
  }

  console.log("[furin] Production client build complete");
  return { entryChunk, cssChunks, entryStyles, preloadManifest, routeStyles };
}
