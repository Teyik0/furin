import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createTmpApp, writeAppFile } from "../support/app-fixtures.ts";
import { runCli } from "../support/process.ts";

test("an app that renders <Link> bundles the client router once, in the browser only", async () => {
  const app = createTmpApp("cli-app-ssr");
  try {
    writeAppFile(
      app.path,
      "src/components/failed.tsx",
      `import { Link } from "@teyik0/furin/link";

export function Failed() {
  return <Link to="/dashboard">Dashboard</Link>;
}`
    );
    writeAppFile(
      app.path,
      "src/pages/index.tsx",
      `import { defineRoute } from "@teyik0/furin";
import { Failed } from "../components/failed";

export const route = defineRoute("/")
  .config({ mode: "ssr" })
  .error(Failed)
  .page(() => <main>Home page</main>);`
    );
    const build = await runCli(["build", "--target", "vercel", "--analyze"], { cwd: app.path });
    expect(build.exitCode).toBe(0);
    const functionDir = join(app.path, ".vercel/output/functions/__server.func");
    const bundle = (
      await Promise.all(
        readdirSync(functionDir)
          .filter((file) => file.endsWith(".js"))
          .map((file) => Bun.file(join(functionDir, file)).text())
      )
    ).join("\n");
    expect(bundle).toContain("data-furin-link");
    // Only the browser's navigation controller reports this failure.
    expect(bundle).not.toContain("popstate_failed");
    // The browser gets Link from the package's browser build alone: a second
    // copy from the sources would read another router context.
    const client: { inputs: { [path: string]: object } } = await Bun.file(
      join(app.path, ".furin/build/analysis/vercel-client.json")
    ).json();
    expect(Object.keys(client.inputs).filter((path) => path.includes("src/client/"))).toEqual([]);
  } finally {
    app.cleanup();
  }
}, 30_000);
