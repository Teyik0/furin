// biome-ignore-all lint/performance/noAwaitInLoops: integration polling waits for the dev server
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { createTmpApp, writeAppFile } from "../../support/app-fixtures.ts";
import { getFreePort } from "../../support/hmr.ts";
import { startProcess } from "../../support/process.ts";

const app = createTmpApp("cli-app");
let server: ReturnType<typeof startProcess> | undefined;

afterAll(async () => {
  server?.kill();
  await server?.exitCode;
  app.cleanup();
});

test("the dev server imports page dependencies through furin.config.ts plugins", async () => {
  writeAppFile(
    app.path,
    "greeting-plugin.ts",
    `export default {
  name: "greeting",
  setup(build) {
    build.onLoad({ filter: /\\.greeting$/ }, async ({ path }) => ({
      contents: \`export default \${JSON.stringify((await Bun.file(path).text()).trim())};\`,
      loader: "js",
    }));
  },
};`
  );
  writeAppFile(
    app.path,
    "furin.config.ts",
    `import greeting from "./greeting-plugin.ts";
export default { plugins: [greeting, { name: "client-only", buildOnly: true, setup() { throw new Error("build-only plugin registered at runtime"); } }] };`
  );
  writeAppFile(app.path, "src/pages/hello.greeting", "Hello from a config plugin");
  writeAppFile(
    app.path,
    "src/pages/index.tsx",
    `import { defineRoute } from "@teyik0/furin";
import greeting from "./hello.greeting";

export const route = defineRoute("/")
  .config({ mode: "ssr" })
  .page(() => <main>{greeting}</main>);`
  );
  const port = await getFreePort();
  server = startProcess(["bun", "--hot", join(app.path, "src/server.ts")], {
    cwd: app.path,
    env: { PORT: String(port) },
  });
  let html = "";
  for (
    let attempt = 0;
    attempt < 80 && !html.includes("Hello from a config plugin");
    attempt += 1
  ) {
    try {
      html = await (await fetch(`http://localhost:${port}/`)).text();
    } catch {
      // The server is still starting.
    }
    await Bun.sleep(250);
  }
  expect(html, server.getStderr()).toContain("Hello from a config plugin");
}, 40_000);
