import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildApp } from "../../../src/build/index.ts";
import { ssgRouteCache } from "../../../src/server/cache/ssg.ts";
import { getProductionTemplate } from "../../../src/server/render/template.ts";
import { createTmpApp, type TmpApp, writeAppFile } from "../../support/app-fixtures.ts";
import { runCli, runProcess } from "../../support/process.ts";

const tmpApps: TmpApp[] = [];

afterEach(() => {
  while (tmpApps.length > 0) {
    tmpApps.pop()?.cleanup();
  }
});

function createOriginApp(): TmpApp {
  const app = createTmpApp("cli-app");
  tmpApps.push(app);
  // A bundled page module lives under .furin/build; its source lives under src/.
  writeAppFile(
    app.path,
    "src/pages/blog/$slug.tsx",
    `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";

const origin = import.meta.url.includes("/.furin/build/") ? "bundle" : "source";
const phase = process.env.FURIN_TEST_PHASE ?? "unset";

export const route = defineRoute("/blog/$slug")
  .config({ mode: "ssg", params: t.Object({ slug: t.String() }) })
  .staticParams(() => [{ slug: "hello-world" }])
  .page(() => <article>rendered-from-{origin} during-{phase}</article>);
`
  );
  return app;
}

test("package builds prerender SSG pages with the built package", async () => {
  const app = createOriginApp();

  await buildApp({ apps: [{ pagesDir: "src/pages", style: "tanstack" }], rootDir: app.path, target: "package" });

  const snapshot = await Bun.file(
    join(app.path, ".furin/build/package/furin-prerender.json")
  ).json();
  expect(snapshot[""].ssg["/blog/hello-world"].html).toContain("rendered-from-<!-- -->bundle");
}, 60_000);

test("static exports render SSG pages in production mode with a production bundle outside the build process", async () => {
  const app = createOriginApp();
  writeAppFile(
    app.path,
    "src/pages/env.tsx",
    `import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/env")
  .config({ mode: "ssg" })
  .page(() => <main>node-env-{process.env.NODE_ENV}</main>);
`
  );
  writeAppFile(
    app.path,
    "src/pages/global.tsx",
    `import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/global")
  .config({ mode: "ssg" })
  .page(() => {
    (globalThis as { __furinStaticRendered?: boolean }).__furinStaticRendered = true;
    return <main>global</main>;
  });
`
  );

  await buildApp({ rootDir: app.path, staticConfig: { outDir: "dist" }, target: "static" });

  const html = await Bun.file(join(app.path, "dist/blog/hello-world/index.html")).text();
  expect(html).toContain("rendered-from-<!-- -->bundle");
  expect(existsSync(join(app.path, ".furin/build/static"))).toBe(false);
  expect(await Bun.file(join(app.path, "dist/env/index.html")).text()).toContain(
    "node-env-<!-- -->production"
  );
  expect(await Bun.file(join(app.path, "dist/global/index.html")).text()).toContain("global");
  expect((globalThis as { __furinStaticRendered?: boolean }).__furinStaticRendered).toBeUndefined();
  expect(getProductionTemplate()).toBeNull();
  expect(ssgRouteCache().size).toBe(0);
}, 60_000);

test("Bun builds prerender SSG pages with the production bundle and the server serves that snapshot", async () => {
  const app = createOriginApp();
  process.env.FURIN_TEST_PHASE = "build";
  try {
    await buildApp({ rootDir: app.path, target: "bun" });
  } finally {
    delete process.env.FURIN_TEST_PHASE;
  }

  const snapshot = await Bun.file(join(app.path, ".furin/build/bun/furin-prerender.json")).json();
  expect(snapshot[""].ssg["/blog/hello-world"].html).toContain("rendered-from-<!-- -->bundle");
  expect(getProductionTemplate()).toBeNull();
  expect(ssgRouteCache().size).toBe(0);

  const result = await runProcess(
    [
      process.execPath,
      "-e",
      'const { default: app } = await import(process.argv[1]); const response = await app.handle(new Request("http://localhost/blog/hello-world")); console.log(await response.text());',
      join(app.path, ".furin/build/bun/_furin-app.js"),
    ],
    { cwd: app.path, env: { FURIN_TEST_PHASE: "runtime" }, timeoutMs: 10_000 }
  );

  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("during-<!-- -->build");
}, 60_000);

test("a build script that never finishes fails the build instead of hanging it", async () => {
  const app = createTmpApp("cli-app");
  tmpApps.push(app);
  const { runBundleScript } = await import("../../../src/adapter/prerender.ts");
  const started = performance.now();
  const run = runBundleScript(
    () => "setInterval(() => {}, 1000);",
    app.path,
    "[furin] Hung script",
    {},
    300
  );
  await expect(run).rejects.toThrow("[furin] Hung script: timed out after 0.3s");
  expect(performance.now() - started).toBeLessThan(5000);
});

test("a build script killed from outside is not reported as a timeout", async () => {
  const app = createTmpApp("cli-app");
  tmpApps.push(app);
  const { runBundleScript } = await import("../../../src/adapter/prerender.ts");
  const run = runBundleScript(
    () => 'process.kill(process.pid, "SIGKILL");',
    app.path,
    "[furin] Killed script",
    {},
    60_000
  );
  const error = await run.then(
    () => undefined,
    (reason: unknown) => reason
  );
  expect(String(error)).toContain("[furin] Killed script");
  expect(String(error)).not.toContain("timed out");
});

test("a build whose i18n.resolve() fails prerenders nothing for that mount, which then renders on demand", async () => {
  const app = createOriginApp();
  writeAppFile(
    app.path,
    "src/server.ts",
    `import { furin } from "@teyik0/furin";
import { Elysia } from "elysia";
const i18n = {
  locales: ["en", "fr"],
  resolve: async () => {
    if (process.env.FURIN_TEST_PHASE === "build") {
      throw new Error("connect ECONNREFUSED");
    }
    return { defaultLocale: "en", locales: ["en", "fr"] };
  },
  tags: ["locales"],
};
export default new Elysia().use(await furin({ i18n, pagesDir: "./src/pages", style: "tanstack" }));
`
  );
  const build = await runCli(["build", "--target", "bun"], {
    cwd: app.path,
    env: { FURIN_TEST_PHASE: "build" },
  });

  expect(build.exitCode, build.stderr).toBe(0);
  expect(
    `${build.stdout}${build.stderr}`.split(
      "i18n.resolve() failed at build time (connect ECONNREFUSED)"
    )
  ).toHaveLength(2);
  const snapshot = await Bun.file(join(app.path, ".furin/build/bun/furin-prerender.json")).json();
  expect(snapshot[""]).toEqual({ ssg: {}, staticParams: {} });

  const result = await runProcess(
    [
      process.execPath,
      "-e",
      'const { default: app } = await import(process.argv[1]); const response = await app.handle(new Request("http://localhost/fr/blog/hello-world")); console.log(response.status, await response.text());',
      join(app.path, ".furin/build/bun/_furin-app.js"),
    ],
    { cwd: app.path, env: { FURIN_TEST_PHASE: "runtime" }, timeoutMs: 10_000 }
  );

  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("200 <!DOCTYPE html>");
  expect(result.stdout).toContain("during-<!-- -->runtime");
}, 60_000);
