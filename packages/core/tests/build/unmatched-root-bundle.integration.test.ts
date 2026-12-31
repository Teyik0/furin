import { expect, test } from "bun:test";
import { createTmpApp, removeAppPath, writeAppFile } from "../support/app-fixtures.ts";
import { getFreePort } from "../support/hmr.ts";
import { waitForHttp } from "../support/http.ts";
import { runCli, startProcess } from "../support/process.ts";

// Root and page share one ISR config: no route is mixed, yet the root's
// loader goes through the segment cache on an unmatched URL.
test("a production bundle renders an unmatched URL inside an ISR root shared by every page", async () => {
  const app = createTmpApp("cli-app");
  let server: ReturnType<typeof startProcess> | undefined;
  try {
    writeAppFile(
      app.path,
      "src/pages/__root.tsx",
      `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "isr", revalidate: 60 })
  .loader(() => ({ name: "Shop A" }))
  .notFound(() => <h1>Page missing</h1>)
  .layout(({ children, name }) => (
    <html lang="en">
      <head><HeadContent /></head>
      <body><header>{name}</header>{children}<Scripts /></body>
    </html>
  ));
`
    );
    writeAppFile(
      app.path,
      "src/pages/index.tsx",
      `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/").config({ mode: "isr", revalidate: 60 }).page(() => <main>Home</main>);
`
    );
    removeAppPath(app.path, "src/pages/blog");
    const build = await runCli(["build", "--target", "bun"], { cwd: app.path });
    expect(build.exitCode, build.stderr).toBe(0);
    const port = await getFreePort();
    const origin = `http://127.0.0.1:${port}`;
    server = startProcess([process.execPath, ".furin/build/bun/server.js"], {
      cwd: app.path,
      env: { NODE_ENV: "production", PORT: String(port) },
    });
    await waitForHttp(`${origin}/`, { timeoutMs: 15_000 });

    const response = await fetch(`${origin}/nope`);

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("<header>Shop A</header>");
  } finally {
    server?.kill();
    await server?.exitCode;
    app.cleanup();
  }
}, 120_000);
