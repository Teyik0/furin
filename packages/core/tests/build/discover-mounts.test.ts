import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { discoverFurinMounts } from "../../src/build/discover-mounts.ts";
import { createTmpApp, writeAppFile } from "../support/app-fixtures.ts";

const app = createTmpApp("cli-app");

afterAll(() => {
  app.cleanup();
});

/** The mounts of a server entry calling `furin(<options>)`, read without evaluating it. */
function mountsOf(options: string) {
  writeAppFile(
    app.path,
    "src/server.ts",
    `import { furin } from "@teyik0/furin";
import Elysia from "elysia";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

export default new Elysia().use(await furin(${options}));`
  );
  return discoverFurinMounts(join(app.path, "src/server.ts"), app.path);
}

test("a literal site object marks a site mount", async () => {
  const [mount] = await mountsOf(`{ site: { key: (host) => host }, style: "tanstack" }`);

  expect(mount?.site).toBe(true);
});

test("site: undefined is no site mount", async () => {
  const [mount] = await mountsOf(`{ site: undefined, style: "tanstack" }`);

  expect(mount).toBeDefined();
  expect(mount?.site).toBeUndefined();
});
