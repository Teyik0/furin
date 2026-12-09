import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PRERENDER_SNAPSHOT_FILE } from "../build/entry-template.ts";
import type { AppPrerender } from "../server/prerender.ts";
import type { StaticExportOptions, StaticExportResult } from "../server/static-export.ts";

/**
 * How the child process reaches the built code: an application module that
 * exports the collector, or a packaged app factory that registers its runtime
 * with the host's Furin copy.
 */
export type PrerenderModule = { kind: "app"; path: string } | { kind: "package"; path: string };

function prerenderScript(module: PrerenderModule, render: boolean, resultPath: string): string {
  const href = JSON.stringify(pathToFileURL(module.path).href);
  const collect =
    module.kind === "app"
      ? `const { __furinPrerender: collect } = await import(${href});`
      : `const { createFurinApp } = await import(${href});
await createFurinApp();
const { collectPrerenders: collect } = await import("@teyik0/furin/internal");`;
  return `${collect}
await Bun.write(${JSON.stringify(resultPath)}, JSON.stringify(await collect(${render})));
process.exit(0);
`;
}

function staticExportScript(
  path: string,
  options: StaticExportOptions,
  resultPath: string
): string {
  return `const { __furinStaticExport } = await import(${JSON.stringify(pathToFileURL(path).href)});
await Bun.write(${JSON.stringify(resultPath)}, JSON.stringify(await __furinStaticExport(${JSON.stringify(options)})));
process.exit(0);
`;
}

/**
 * Writes the sidecar the server bundle imports: per mount prefix, the SSG
 * documents Furin serves from memory and the build's `staticParams()` values.
 */
export function writePrerenderSnapshot(targetDir: string, prerenders: AppPrerender[]): void {
  const snapshot = Object.fromEntries(
    prerenders.map(({ prefix, ssg, staticParams }) => [prefix, { ssg, staticParams }])
  );
  writeFileSync(join(targetDir, PRERENDER_SNAPSHOT_FILE), `${JSON.stringify(snapshot)}\n`);
}

/** A prerender that runs longer than this is a hung loader, not a big site. */
export const BUNDLE_SCRIPT_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs a script in a child process of the build and returns the JSON it wrote
 * to the result path it was given. The child is killed after `timeoutMs`.
 */
export async function runBundleScript<T>(
  script: (resultPath: string) => string,
  cwd: string,
  failure: string,
  env: { [name: string]: string },
  timeoutMs: number
): Promise<T> {
  const resultPath = join(cwd, ".furin", "build", `bundle-script-${crypto.randomUUID()}.json`);
  const started = performance.now();
  const child = Bun.spawn([process.execPath, "-e", script(resultPath)], {
    cwd,
    env: { ...process.env, ...env },
    killSignal: "SIGKILL",
    stderr: "pipe",
    stdout: "pipe",
    timeout: timeoutMs,
  });
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    // A SIGKILL from outside (the OOM killer) is a crash, not this timeout.
    if (child.signalCode === "SIGKILL" && performance.now() - started >= timeoutMs) {
      throw new Error(`${failure}: timed out after ${timeoutMs / 1000}s\n${stderr}\n${stdout}`);
    }
    if (exitCode !== 0) {
      throw new Error(`${failure}:\n${stderr}\n${stdout}`);
    }
    return JSON.parse(readFileSync(resultPath, "utf8")) as T;
  } finally {
    rmSync(resultPath, { force: true });
  }
}

/**
 * Runs the build-time prerender pass inside the built production code, in a
 * child process, so the build never renders from sources in its own process.
 */
export async function prerenderFromBundle(
  module: PrerenderModule,
  cwd: string,
  render: boolean
): Promise<AppPrerender[]> {
  const prerenders = await runBundleScript<AppPrerender[]>(
    (resultPath) => prerenderScript(module, render, resultPath),
    cwd,
    "[furin] Production prerender failed",
    { NODE_ENV: "production" },
    BUNDLE_SCRIPT_TIMEOUT_MS
  );
  for (const { warning } of prerenders) {
    if (warning !== undefined) {
      console.warn(warning);
    }
  }
  return prerenders;
}

/** Renders a static export inside its temporary production bundle, in a child process. */
export function exportStaticFromBundle(
  path: string,
  cwd: string,
  options: StaticExportOptions
): Promise<StaticExportResult> {
  return runBundleScript(
    (resultPath) => staticExportScript(path, options, resultPath),
    cwd,
    "[furin] static: export failed",
    { NODE_ENV: "production" },
    BUNDLE_SCRIPT_TIMEOUT_MS
  );
}
