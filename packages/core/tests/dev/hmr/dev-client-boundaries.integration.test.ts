// biome-ignore-all lint/performance/noAwaitInLoops: integration polling waits for the dev server
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTmpApp, writeAppFile } from "../../support/app-fixtures.ts";
import { getFreePort } from "../../support/hmr.ts";
import { startProcess } from "../../support/process.ts";

const COUNTER = 'registerClientLoader("';

function page(loaderUsesCounter: boolean): string {
  return `import { defineRoute } from "@teyik0/furin";
import Counter from "../counter";

export const route = defineRoute("/")
  .config({ mode: "ssr" })
  .loader(() => ({ kind: ${loaderUsesCounter ? "typeof Counter" : '"none"'} }))
  .page(({ kind }) => <main>{kind}<Counter /></main>);`;
}

describe.serial("dev client boundaries follow edits", () => {
  const app = createTmpApp("cli-app");
  let server: ReturnType<typeof startProcess>;
  const hydrate = () => {
    try {
      return readFileSync(join(app.path, ".furin/_hydrate.tsx"), "utf8");
    } catch {
      return "";
    }
  };
  const counterIsBoundary = () => hydrate().includes(COUNTER) && hydrate().includes("counter");
  const waitFor = async (expected: boolean) => {
    for (let attempt = 0; attempt < 60 && counterIsBoundary() !== expected; attempt += 1) {
      await Bun.sleep(250);
    }
    return counterIsBoundary();
  };

  beforeAll(async () => {
    writeAppFile(
      app.path,
      "src/counter.tsx",
      '"use client";\nexport default function Counter() { return <button type="button">0</button>; }'
    );
    writeAppFile(app.path, "src/pages/index.tsx", page(false));
    const port = await getFreePort();
    server = startProcess(["bun", "--hot", join(app.path, "src/server.ts")], {
      cwd: app.path,
      env: { PORT: String(port) },
    });
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        if ((await fetch(`http://localhost:${port}/`)).ok) {
          return;
        }
      } catch {
        // The server is still starting.
      }
      await Bun.sleep(250);
    }
    throw new Error(`Development server did not start\n${server.getStderr()}`);
  }, 30_000);

  afterAll(async () => {
    server?.kill();
    await server?.exitCode;
    app.cleanup();
  });

  test("a client module the page view alone uses is not a server boundary", () => {
    expect(counterIsBoundary()).toBe(false);
  });

  test("using it in the loader makes it a boundary", async () => {
    writeAppFile(app.path, "src/pages/index.tsx", page(true));
    expect(await waitFor(true)).toBe(true);
  }, 20_000);

  test("moving that use back into the view, with the same imports, drops it", async () => {
    writeAppFile(app.path, "src/pages/index.tsx", page(false));
    expect(await waitFor(false)).toBe(false);
  }, 20_000);

  test("removing use client from the module drops it too", async () => {
    writeAppFile(app.path, "src/pages/index.tsx", page(true));
    expect(await waitFor(true)).toBe(true);
    writeAppFile(
      app.path,
      "src/counter.tsx",
      'export default function Counter() { return <button type="button">0</button>; }'
    );
    expect(await waitFor(false)).toBe(false);
  }, 30_000);
});
