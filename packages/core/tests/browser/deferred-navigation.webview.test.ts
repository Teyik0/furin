// biome-ignore-all lint/performance/noAwaitInLoops: browser assertions poll observable navigation state
import { expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getFreePort } from "../support/hmr.ts";
import { waitForHttp } from "../support/http.ts";
import { startProcess } from "../support/process.ts";

const browserTest = process.env.FURIN_WEBVIEW_TESTS === "1" ? test : test.skip;
const coreDirectory = resolve(import.meta.dir, "../..");

interface RevealTimes {
  skeleton?: number;
  stats?: number;
}

const files: { [path: string]: string } = {
  "package.json": JSON.stringify({ name: "deferred-navigation-consumer", type: "module" }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx" } }),
  "furin.config.ts": `import { defineConfig } from "@teyik0/furin/config";
export default defineConfig({ serverEntry: "src/server.ts", apps: [{ pagesDir: "src/pages", style: "tanstack" }] });`,
  "src/server.ts": `import { Elysia } from "elysia";
import { furin } from "@teyik0/furin";
const app = new Elysia().use(await furin({ pagesDir: import.meta.dir + "/pages", style: "tanstack" }));
if (import.meta.main) app.listen(Number(process.env.PORT));
export default app;`,
  // A non-route module importing Await from the package root, as apps do.
  "src/stats.tsx": `import { Await } from "@teyik0/furin";
import { Suspense } from "react";
const skeleton = <p data-testid="skeleton">loading</p>;
const render = (value: string) => <p data-testid="stats">{value}</p>;
export function FallbackStats({ stats }: { stats: Promise<string> }) {
  return <Await fallback={skeleton} resolve={stats}>{render}</Await>;
}
export function PlainStats({ stats }: { stats: Promise<string> }) {
  return <Suspense fallback={skeleton}><Await resolve={stats}>{render}</Await></Suspense>;
}`,
  "src/pages/__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute().config({ mode: "ssr" })
  .layout(({ children }) => <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>);`,
  "src/pages/index.tsx": `import { defineRoute } from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
import { useEffect, useState } from "react";
function Home() {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return <main data-hydrated={hydrated} data-page="home">
    <Link data-testid="to-fallback" to="/fallback">Fallback</Link>
    <Link data-testid="to-plain" to="/plain">Plain</Link>
  </main>;
}
export const route = defineRoute("/").config({ mode: "ssr" }).page(Home);`,
};
for (const [page, component] of [
  ["fallback", "FallbackStats"],
  ["plain", "PlainStats"],
] as const) {
  files[`src/pages/${page}.tsx`] = `import { defer, defineRoute } from "@teyik0/furin";
import { ${component} } from "../stats";
export const route = defineRoute("/${page}").config({ mode: "ssr" })
  .loader(() => defer({ stats: Bun.sleep(50).then(() => "ready") }))
  .page(({ stats }) => <main data-page="${page}"><${component} stats={stats} /></main>);`;
}

async function createConsumerApp(): Promise<string> {
  // A copied package outside the workspace resolves Furin through its package exports.
  const directory = mkdtempSync(join(tmpdir(), "furin-deferred-navigation-"));
  const modules = join(directory, "node_modules");
  mkdirSync(modules);
  const dependencies = join(coreDirectory, "node_modules");
  for (const entry of readdirSync(dependencies)) {
    if (entry.startsWith(".")) {
      continue;
    }
    const names = entry.startsWith("@")
      ? readdirSync(join(dependencies, entry)).map((name) => `${entry}/${name}`)
      : [entry];
    for (const name of names) {
      if (name === "@teyik0/furin") {
        continue;
      }
      const target = join(modules, name);
      mkdirSync(join(target, ".."), { recursive: true });
      symlinkSync(realpathSync(join(dependencies, name)), target, "dir");
    }
  }
  const packageDirectory = join(modules, "@teyik0/furin");
  mkdirSync(packageDirectory, { recursive: true });
  for (const name of ["package.json", "src", "dist"]) {
    cpSync(join(coreDirectory, name), join(packageDirectory, name), { recursive: true });
  }
  for (const [path, contents] of Object.entries(files)) {
    await Bun.write(join(directory, path), contents);
  }
  return directory;
}

async function waitFor(view: InstanceType<typeof Bun.WebView>, expression: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await view.evaluate(expression)) {
      return;
    }
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${expression}`);
}

/** Navigates client-side from the home page and times the skeleton and the resolved stats. */
async function revealAfterNavigation(
  view: InstanceType<typeof Bun.WebView>,
  origin: string,
  page: "fallback" | "plain"
): Promise<RevealTimes> {
  await view.navigate(`${origin}/`);
  await waitFor(view, 'document.querySelector("[data-hydrated=true]") !== null');
  await view.evaluate(`(() => {
  window.__reveal = {};
  new MutationObserver(() => {
    const now = performance.now();
    if (window.__reveal.skeleton === undefined && document.querySelector("[data-testid=skeleton]")) window.__reveal.skeleton = now;
    if (window.__reveal.stats === undefined && document.querySelector("[data-testid=stats]")) window.__reveal.stats = now;
  }).observe(document.body, { childList: true, subtree: true });
  return true;
})()`);
  await view.click(`[data-testid="to-${page}"]`);
  await waitFor(view, "window.__reveal.stats !== undefined");
  return (await view.evaluate("window.__reveal")) as RevealTimes;
}

browserTest(
  "a deferred field reveals its value without React's 300 ms Suspense delay after a client navigation (production)",
  async () => {
    const directory = await createConsumerApp();
    let server: ReturnType<typeof startProcess> | undefined;
    let viewToClose: InstanceType<typeof Bun.WebView> | undefined;
    try {
      const builder = Bun.spawn(
        [
          process.execPath,
          "node_modules/@teyik0/furin/src/cli/index.ts",
          "build",
          "--target",
          "bun",
        ],
        { cwd: directory, stdout: "pipe", stderr: "pipe", timeout: 30_000 }
      );
      const [code, stdout, stderr] = await Promise.all([
        builder.exited,
        new Response(builder.stdout).text(),
        new Response(builder.stderr).text(),
      ]);
      expect(code, `${stdout}\n${stderr}`).toBe(0);
      const port = await getFreePort();
      const origin = `http://127.0.0.1:${port}`;
      server = startProcess([process.execPath, ".furin/build/bun/server.js"], {
        cwd: directory,
        env: { NODE_ENV: "production", PORT: String(port) },
      });
      const errors: string[] = [];
      const view = new Bun.WebView({
        backend: { type: "chrome", url: false },
        console(type, ...messages) {
          if (type === "error") {
            errors.push(messages.map(String).join(" "));
          }
        },
      });
      viewToClose = view;
      await waitForHttp(`${origin}/`, { timeoutMs: 15_000 });

      const plain = await revealAfterNavigation(view, origin, "plain");
      const fallback = await revealAfterNavigation(view, origin, "fallback");

      // React holds a committed Suspense fallback for 300 ms; `fallback` on Await avoids it.
      expect((plain.stats ?? 0) - (plain.skeleton ?? 0)).toBeGreaterThanOrEqual(250);
      expect(fallback.skeleton).toBeDefined();
      expect((fallback.stats ?? 0) - (fallback.skeleton ?? 0)).toBeLessThan(200);
      expect(errors).toEqual([]);
    } finally {
      viewToClose?.close();
      server?.kill();
      await server?.exitCode;
      rmSync(directory, { force: true, maxRetries: 50, recursive: true, retryDelay: 100 });
    }
  },
  60_000
);
