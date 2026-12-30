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

const ADMIN_FILES = {
  "src/admin/__root.tsx": `import { defineRootRoute } from "@teyik0/furin";
export const route = defineRootRoute().config({ mode: "ssr" }).layout(({ children }) => children);
`,
  "src/admin/index.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/admin/").config({ mode: "ssr", tags: ["admin-home"] }).page(() => null);
`,
  "src/admin/gallery/$id.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/admin/gallery/$id")
  .config({ mode: "ssr", params: t.Object({ id: t.String() }) })
  .page(() => null);
`,
};
const ADMIN_MOUNT = `await furin({ pagesDir: "./src/admin", prefix: "/admin", style: "tanstack" })`;
const ADMIN_ROUTES = `    "/admin": typeof import("./src/admin/index").route;
    "/admin/gallery/:id": typeof import("./src/admin/gallery/$id").route;`;

async function typegenWithAdmin(mounts: string[]): Promise<string> {
  const app = createTmpApp("cli-app");
  try {
    for (const [path, contents] of Object.entries(ADMIN_FILES)) {
      writeAppFile(app.path, path, contents);
    }
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import Elysia from "elysia";
export default new Elysia()${mounts.map((mount) => `.use(${mount})`).join("")};`
    );
    const result = await runCli(["typegen"], { cwd: app.path });
    expect(result.exitCode, result.stderr).toBe(0);
    return readFileSync(join(app.path, "furin-env.d.ts"), "utf8");
  } finally {
    app.cleanup();
  }
}

test("furin typegen declares the routes of a prefixed mount under its prefix", async () => {
  const content = await typegenWithAdmin([
    ADMIN_MOUNT,
    `await furin({ pagesDir: "./src/pages", style: "tanstack" })`,
  ]);

  expect(content).toContain(`${ADMIN_ROUTES}\n    ${ROUTE_MAP_ENTRY}`);
  expect(content).toContain('"admin-home": \'admin-home\';');
});

test("furin typegen declares the routes of an app without a root mount", async () => {
  const content = await typegenWithAdmin([ADMIN_MOUNT]);

  expect(content).toContain(`  interface RouteMap {\n${ADMIN_ROUTES}\n  }`);
});
