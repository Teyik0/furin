#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildApp, generateRouteTypes } from "../build/index.ts";
import type { BuildAppOptions } from "../build/types.ts";
import { BUILD_TARGETS, type FurinTarget } from "../config.ts";
import type { RouteStyle } from "../plugin/route-manifest.ts";
import { normalizePrefix } from "../server/instance.ts";
import { loadCliConfig } from "./config.ts";
import { runDevelopment } from "./dev.ts";
import { formatMigrationReport, migrate } from "./migrate.ts";
import { normalizeStaticPreviewBasePath, startStaticPreview } from "./preview.ts";

const argv = process.argv.slice(2);
const [command] = argv;

function log(msg: string): void {
  console.log(`\x1b[32m◆\x1b[0m ${msg}`);
}

function bail(msg: string): never {
  console.error(`\x1b[31m✗\x1b[0m ${msg}`);
  process.exit(1);
}

/** `--pagesDir` / config `pagesDir` builds one explicit app, which needs its routing style. */
function singleApp(
  pagesDir: string | undefined,
  style: string | undefined,
  prefix: string | undefined
): [{ pagesDir: string; prefix: string; style: RouteStyle }] | undefined {
  if (!pagesDir) {
    return;
  }
  if (style !== "nextjs" && style !== "tanstack") {
    bail(
      `pagesDir ${pagesDir} needs its file-routing style: pass --style nextjs|tanstack or set \`style\` in furin.config.ts.`
    );
  }
  return [{ pagesDir, prefix: normalizePrefix(prefix), style }];
}

/** `--compile` selects the mode; `aot` and `trim` still come from the config. */
function resolveCompile(
  flag: string | boolean | undefined,
  configCompile: BuildAppOptions["compile"]
): BuildAppOptions["compile"] {
  if (flag === undefined || flag === false) {
    return configCompile;
  }
  const mode = flag === true ? "server" : flag;
  if (mode !== "server" && mode !== "embed") {
    bail(`Invalid compile mode "${mode}". Valid: --compile server or --compile embed`);
  }
  return typeof configCompile === "object" ? { ...configCompile, mode } : mode;
}

function extractCompileFlag(args: string[]): {
  compileFlag: string | boolean | undefined;
  parseableArgs: string[];
} {
  const parseableArgs: string[] = [];
  let compileFlag: string | boolean | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") {
      parseableArgs.push(...args.slice(index));
      break;
    }
    if (arg === "--compile") {
      const next = args[index + 1];
      if (next && !next.startsWith("-")) {
        compileFlag = next;
        index += 1;
      } else {
        compileFlag = true;
      }
      continue;
    }
    if (arg?.startsWith("--compile=")) {
      compileFlag = arg.slice("--compile=".length);
      continue;
    }
    if (arg) {
      parseableArgs.push(arg);
    }
  }

  return { compileFlag, parseableArgs };
}

if (command === "dev") {
  await runDevelopment(process.cwd(), argv.slice(1));
} else if (command === "preview") {
  let rawValues: ReturnType<typeof parseArgs>["values"];
  try {
    rawValues = parseArgs({
      args: argv.slice(1),
      options: {
        basePath: { type: "string" },
        config: { type: "string" },
        dir: { type: "string" },
        port: { type: "string" },
      },
      strict: true,
    }).values;
  } catch (error) {
    bail(error instanceof Error ? error.message : String(error));
  }

  const values = rawValues as {
    basePath?: string;
    config?: string;
    dir?: string;
    port?: string;
  };
  const config = await loadCliConfig(process.cwd(), values.config);
  const port = values.port === undefined ? 3000 : Number(values.port);
  if (
    (values.port !== undefined && !/^\d+$/.test(values.port)) ||
    !(Number.isInteger(port) && port >= 0 && port <= 65_535)
  ) {
    bail(`Invalid preview port "${values.port}". Expected an integer between 0 and 65535.`);
  }

  const distDir = resolve(config.rootDir, values.dir ?? config.static?.outDir ?? "dist");
  const basePath = normalizeStaticPreviewBasePath(values.basePath ?? config.static?.basePath ?? "");
  const server = startStaticPreview({ basePath, distDir, port });
  log("Static preview ready");
  console.log(`  Local:  ${new URL(`${basePath || ""}/`, server.url)}`);
  console.log(`  Serves: ${distDir}`);
  console.log("  Press Ctrl+C to stop\n");
} else if (command === "build") {
  const buildArgv = argv.slice(1);
  const { compileFlag, parseableArgs } = extractCompileFlag(buildArgv);
  let rawValues: ReturnType<typeof parseArgs>["values"];
  try {
    rawValues = parseArgs({
      args: parseableArgs,
      options: {
        analyze: { type: "boolean" },
        config: { type: "string" },
        external: { type: "string", multiple: true },
        output: { type: "string" },
        pagesDir: { type: "string" },
        prefix: { type: "string" },
        style: { type: "string" },
        target: { type: "string" },
      },
      strict: true,
    }).values;
  } catch (error) {
    bail(error instanceof Error ? error.message : String(error));
  }

  const values = rawValues as {
    analyze?: boolean;
    external?: string[];
    output?: string;
    target?: string;
    pagesDir?: string;
    prefix?: string;
    style?: string;
    config?: string;
  };

  const config = await loadCliConfig(process.cwd(), values.config);
  const configTargets = config.targets ?? ["bun"];
  const targetName = (entry: FurinTarget): string =>
    typeof entry === "string" ? entry : entry.name;
  // --target names a configured target (so adapter options apply), else a built-in one.
  const target: FurinTarget | FurinTarget[] | "all" =
    values.target === undefined || values.target === "all"
      ? (values.target ?? configTargets)
      : (configTargets.find((entry) => targetName(entry) === values.target) ??
        (values.target as FurinTarget));

  if (
    typeof target === "string" &&
    target !== "all" &&
    !(BUILD_TARGETS as readonly string[]).includes(target)
  ) {
    bail(`Unsupported build target "${target}". Valid: ${BUILD_TARGETS.join(", ")}, all`);
  }

  const resolvedServerEntry = config.serverEntry
    ? resolve(config.rootDir, config.serverEntry)
    : undefined;
  if (resolvedServerEntry !== undefined && !existsSync(resolvedServerEntry)) {
    throw new Error(`[furin] Entrypoint ${config.serverEntry} not found`);
  }
  const targets = Array.isArray(target) || target === "all" ? target : [target];
  const targetLabel = targets === "all" ? targets : targets.map(targetName).join(", ");

  const output = values.output ?? config.bun?.output;
  if (output !== undefined && output !== "app" && output !== "server") {
    bail(`Invalid Bun output "${output}". Valid: app, server`);
  }
  if (values.output !== undefined && targetLabel !== "bun") {
    bail("--output requires --target bun");
  }
  if (values.external !== undefined && targetLabel !== "bun") {
    bail("--external requires --target bun");
  }

  log(`Building Furin for ${targetLabel}…`);

  const result = await buildApp({
    analyze: values.analyze,
    bun: output === undefined ? undefined : { output },
    // --pagesDir/--prefix build a single explicit app; otherwise fall back to
    // the config's `apps` list (then to server.ts scanning inside buildApp).
    // normalizePrefix here so a bad --prefix fails before buildApp starts
    // (resolveAppSpecs normalizes config-provided prefixes the same way).
    apps:
      singleApp(values.pagesDir ?? config.pagesDir, values.style ?? config.style, values.prefix) ??
      config.apps,
    clientLogging: config.clientLogging ?? false,
    compile: resolveCompile(compileFlag, config.bun?.compile),
    optimizeImports: config.optimizeImports,
    plugins: config.plugins,
    serverExternalPackages: values.external,
    preload: config.preload,
    reactCompiler: config.reactCompiler,
    rootDir: config.rootDir,
    serverEntry: resolvedServerEntry,
    serverSourceMaps: config.serverSourceMaps,
    staticConfig: config.static,
    target,
  });

  const built = Object.keys(result.targets).join(", ") || "none";
  log(`Done: ${built} → .furin/build`);
} else if (command === "typegen") {
  let rawValues: ReturnType<typeof parseArgs>["values"];
  try {
    rawValues = parseArgs({
      args: argv.slice(1),
      options: {
        config: { type: "string" },
        pagesDir: { type: "string" },
        style: { type: "string" },
      },
      strict: true,
    }).values;
  } catch (error) {
    bail(error instanceof Error ? error.message : String(error));
  }

  const values = rawValues as { config?: string; pagesDir?: string; style?: string };
  const config = await loadCliConfig(process.cwd(), values.config);
  await generateRouteTypes({
    apps:
      singleApp(values.pagesDir ?? config.pagesDir, values.style ?? config.style, undefined) ??
      config.apps,
    plugins: config.plugins,
    rootDir: config.rootDir,
    serverEntry: config.serverEntry,
  });
  log("Route types written to furin-env.d.ts");
} else if (command === "migrate") {
  let rawValues: ReturnType<typeof parseArgs>["values"];
  try {
    rawValues = parseArgs({
      args: argv.slice(1),
      options: {
        "dry-run": { type: "boolean" },
        force: { type: "boolean" },
        pagesDir: { type: "string" },
        style: { type: "string" },
      },
      strict: true,
    }).values;
  } catch (error) {
    bail(error instanceof Error ? error.message : String(error));
  }

  const values = rawValues as {
    "dry-run"?: boolean;
    force?: boolean;
    pagesDir?: string;
    style?: string;
  };
  if (values.style !== "nextjs" && values.style !== "tanstack") {
    bail("furin migrate needs the routing style to migrate to: --style nextjs|tanstack");
  }
  const dryRun = values["dry-run"] === true;
  try {
    const report = migrate({
      cwd: process.cwd(),
      dryRun,
      force: values.force === true,
      pagesDir: values.pagesDir ?? "src/pages",
      style: values.style,
    });
    console.log(formatMigrationReport(report, dryRun));
  } catch (error) {
    bail(error instanceof Error ? error.message : String(error));
  }
} else if (!command || command === "help") {
  console.log(
    `Furin CLI

USAGE
  furin dev [--web | --desktop] [--port number] [--host hostname]
  furin build [options]
  furin preview [options]
  furin typegen [options]
  furin migrate --style nextjs|tanstack [options]

BUILD OPTIONS
  --target    ${BUILD_TARGETS.join(" | ")} | all  (default: bun)
              "package" builds a publishable Elysia-plugin artifact (register.js + factory + client assets)
  --pagesDir  Pages directory
  --style     File-routing style of --pagesDir: nextjs or tanstack
  --prefix    Mount prefix for the built app (e.g. /admin) — pairs with --pagesDir
  --config    Config file path
  --compile   server | embed  Compile to binary: "server" keeps client on disk, "embed" is self-contained
  --output    app | server  Bun only: inert app.js or listening server.js (default: server)
  --external  Bun only: package to exclude from the server bundle (repeatable)
  --analyze   Write complete bundle metafiles to .furin/build/analysis

TYPEGEN OPTIONS
  Writes furin-env.d.ts for every mounted app (run it before tsc in CI)
  --pagesDir  Pages directory (default: config pagesDir, config apps, then the server entry's furin() mounts)
  --style     File-routing style of --pagesDir: nextjs or tanstack
  --config    Config file path

MIGRATE OPTIONS
  Converts a Furin 0.8 pages directory (root.tsx, _route.tsx, [id].tsx) to a routing style
  --style     nextjs or tanstack
  --pagesDir  Pages directory (default: src/pages)
  --dry-run   Print the plan and change nothing
  --force     Run on a git work tree with uncommitted changes

PREVIEW OPTIONS
  --dir       Static export directory (default: static.outDir or dist)
  --basePath  Static export base path (default: static.basePath or "")
  --port      Listening port (default: 3000)
  --config    Config file path
`
  );
} else {
  bail(`Unknown command "${command}". Run "furin help" for usage.`);
}
