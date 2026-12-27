import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createTmpApp, type TmpApp, writeAppFile } from "../../support/app-fixtures.ts";
import { type RunningCli, runCli, startProcess } from "../../support/process.ts";

const SERVER_URL_RE = /Server running at (http:\/\/localhost:\d+)/;

const tmpApps: TmpApp[] = [];
const servers: RunningCli[] = [];

afterEach(async () => {
  // Windows refuses to remove the directory of a server that has not exited yet.
  await Promise.all(
    servers.splice(0).map((server) => {
      server.kill("SIGKILL");
      return server.exitCode;
    })
  );
  while (tmpApps.length > 0) {
    tmpApps.pop()?.cleanup();
  }
});

async function serverUrl(server: RunningCli): Promise<string> {
  // macOS scans a freshly compiled executable before its first launch: seconds, more under load.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const url = server.getStdout().match(SERVER_URL_RE)?.[1];
    if (url !== undefined) {
      return url;
    }
    // biome-ignore lint/performance/noAwaitInLoops: polls the server log until it listens
    await Bun.sleep(50);
  }
  throw new Error(`Compiled server did not start:\n${server.getStdout()}\n${server.getStderr()}`);
}

test("a compiled server answers dynamicParams: false from the build's staticParams() list", async () => {
  const app = createTmpApp("cli-app");
  tmpApps.push(app);
  writeAppFile(
    app.path,
    "src/server.ts",
    `import { furin, knownPagePaths, revalidatePath } from "@teyik0/furin";
import Elysia from "elysia";

const calls = globalThis as { staticParamsCalls?: number };
export default new Elysia()
  .get("/api/calls", () => calls.staticParamsCalls ?? 0)
  .get("/api/known", async () => (await knownPagePaths()).map(({ path }) => path))
  .post("/api/revalidate", () => revalidatePath("/docs/later", "page"))
  .use(await furin({ pagesDir: \`\${import.meta.dir}/pages\`, style: "tanstack" }));
`
  );
  writeAppFile(
    app.path,
    "src/pages/docs/$slug.tsx",
    `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
const calls = globalThis as { staticParamsCalls?: number };
export const route = defineRoute("/docs/$slug")
  .config({ dynamicParams: false, mode: "isr", params: t.Object({ slug: t.String() }), revalidate: 60 })
  .staticParams(() => {
    calls.staticParamsCalls = (calls.staticParamsCalls ?? 0) + 1;
    return (process.env.FURIN_TEST_SLUGS ?? "intro").split(",").map((slug) => ({ slug }));
  })
  .loader(({ params }) => ({ slug: params.slug }))
  .notFound(() => <main>no such doc</main>)
  .page(({ slug }) => <main>Doc {slug}</main>);`
  );

  const built = await runCli(["build", "--target", "bun", "--compile", "server"], {
    cwd: app.path,
  });
  expect(built.exitCode, built.stderr + built.stdout).toBe(0);
  const targetDir = join(app.path, ".furin/build/bun");
  const binary = existsSync(join(targetDir, "server"))
    ? join(targetDir, "server")
    : join(targetDir, "server.exe");

  // "later" is what staticParams() returns now: the server keeps the build's list.
  const server = startProcess([binary], {
    cwd: app.path,
    env: { FURIN_TEST_SLUGS: "intro,later", PORT: "0" },
  });
  servers.push(server);
  const url = await serverUrl(server);
  const get = (path: string) => fetch(new URL(path, url));

  const known = await get("/docs/intro");
  expect(known.status).toBe(200);
  expect(await known.text()).toContain("Doc <!-- -->intro");
  for (const path of ["/docs/unknown", "/docs/later"]) {
    // biome-ignore lint/performance/noAwaitInLoops: one request per path
    const unknown = await get(path);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate");
    expect(await unknown.text()).toContain("no such doc");
  }
  expect(await (await fetch(new URL("/api/revalidate", url), { method: "POST" })).text()).toBe(
    "false"
  );
  expect((await get("/docs/later")).status).toBe(404);

  const paths = (await (await get("/api/known")).json()) as string[];
  expect(paths).toContain("/docs/intro");
  expect(paths).not.toContain("/docs/later");
  expect(await (await get("/api/calls")).text()).toBe("0");

  // Without dynamicParams: false, an unknown param still renders and is cached.
  const blog = await get("/blog/unknown");
  expect(blog.status).toBe(200);
  expect(blog.headers.get("cache-control")).toBe(
    "public, max-age=0, must-revalidate, s-maxage=31536000"
  );
}, 60_000);
