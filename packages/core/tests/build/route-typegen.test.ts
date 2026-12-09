import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createTmpApp, writeAppFile } from "../support/app-fixtures.ts";
import { runCli } from "../support/process.ts";

const ROUTE_MAP_ENTRY = '"/blog/:slug": typeof import("./src/pages/blog/$slug").route;';
const FILE_ROUTES_ENTRY = `    "/blog/$slug": {
      kind: "page";
      pattern: "/blog/:slug";
      parent: typeof import("./src/pages/__root").route;
      pathParams: { slug: string };
    };`;

test("furin typegen writes furin-env.d.ts without starting the app", async () => {
  const app = createTmpApp("cli-app");
  try {
    rmSync(join(app.path, "furin-env.d.ts"));

    const result = await runCli(["typegen"], { cwd: app.path });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const content = readFileSync(join(app.path, "furin-env.d.ts"), "utf8");
    expect(content).toContain(ROUTE_MAP_ENTRY);
    expect(content).toContain(FILE_ROUTES_ENTRY);
  } finally {
    app.cleanup();
  }
});

test("furin typegen reads literal furin() mounts without evaluating the server entry", async () => {
  const app = createTmpApp("cli-app");
  try {
    rmSync(join(app.path, "furin-env.d.ts"));
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import Elysia from "elysia";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

export default new Elysia().use(await furin({ pagesDir: \`\${import.meta.dir}/pages\`, style: "tanstack" }));`
    );

    const result = await runCli(["typegen"], { cwd: app.path });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(app.path, "furin-env.d.ts"), "utf8")).toContain(ROUTE_MAP_ENTRY);
  } finally {
    app.cleanup();
  }
});

test("furin typegen declares the furin({ i18n }) tags as cache tags", async () => {
  const app = createTmpApp("cli-app");
  try {
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import Elysia from "elysia";
const i18n = {
  locales: ["en", "fr"],
  resolve: async () => ({ defaultLocale: "en", locales: ["en", "fr"] }),
  tags: ["locales"],
};
export default new Elysia().use(await furin({ i18n, pagesDir: "./src/pages", style: "tanstack" }));`
    );

    const result = await runCli(["typegen"], { cwd: app.path });

    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(join(app.path, "furin-env.d.ts"), "utf8")).toContain(
      "locales: 'locales';"
    );
  } finally {
    app.cleanup();
  }
});
