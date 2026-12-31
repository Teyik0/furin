import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { discoverFurinMounts } from "../../src/build/discover-mounts.ts";
import { createTmpApp, removeAppPath, writeAppFile } from "../support/app-fixtures.ts";
import { runCli, runProcess } from "../support/process.ts";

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

throw new Error("the entry was evaluated");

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

/** The mounts of `src/<name>.ts`, which declares `<declarations>` then calls `furin(<options>)`. */
function mountsWith(name: string, declarations: string, options: string) {
  writeAppFile(
    app.path,
    `src/${name}.ts`,
    `import { furin } from "@teyik0/furin";
import Elysia from "elysia";

${declarations}

export default new Elysia().use(await furin(${options}));`
  );
  return discoverFurinMounts(join(app.path, `src/${name}.ts`), app.path);
}

const REQUIRE_ENV = 'throw new Error("the entry was evaluated");';
const RESOLVE = "const resolve = async () => ({ defaultLocale: 'fr', locales: ['fr'] });";

test.each([
  '["fr", "en"]',
  '["fr", "en"] as const',
  '["fr", "en"] satisfies readonly string[]',
  '(["fr", "en"] as const) satisfies readonly string[]',
])("i18n locales %s are read without evaluating the entry", async (locales) => {
  const mounts = await mountsOf(
    `{ i18n: { locales: ${locales}, origin: process.env.ORIGIN, resolve: loadLocales, tags: ["locales"] as const }, style: "tanstack" }`
  );

  expect(mounts).toEqual([
    {
      i18n: { locales: ["fr", "en"], tags: ["locales"] },
      pagesDir: "src/routes",
      prefix: "",
      style: "tanstack",
    },
  ]);
});

test.each([
  ['tags: ["locales"]', `prefix: "/shop"`],
  ["tags: ({ site }) => [site]", "site: { key: (host) => host }"],
  ["tags: function () { return []; }", `pagesDir: "./src/pages"`],
])(
  "literal i18n with %s and %s registers what evaluating the entry does",
  async (tags, option) => {
    const literal = await mountsWith(
      `literal-${crypto.randomUUID()}`,
      `${REQUIRE_ENV}\n${RESOLVE}`,
      `{ i18n: { locales: ["fr", "en"], resolve, ${tags} }, ${option}, style: "tanstack" }`
    );
    const evaluated = await mountsWith(
      `evaluated-${crypto.randomUUID()}`,
      `${RESOLVE}\nconst locales = ["fr", "en"];`,
      `{ i18n: { locales, resolve, ${tags} }, ${option}, style: "tanstack" }`
    );

    expect(literal).toEqual(evaluated);
  },
  30_000
);

test.each([
  ["a spread in i18n", "const shared = { tags: [] };", '{ ...shared, locales: ["fr"], resolve }'],
  ["no locales", "", '{ resolve, tags: ["locales"] }'],
  ["locales that are not an array", "", '{ locales: "fr", resolve, tags: [] }'],
  ["an empty locales array", "", "{ locales: [], resolve, tags: [] }"],
  [
    "a locale that is no string literal",
    'const fr = "fr";',
    '{ locales: [fr, "en"], resolve, tags: [] }',
  ],
  ["a locale built by a call", "", '{ locales: ["fr", "EN".toLowerCase()], resolve, tags: [] }'],
  ["locales from a local binding", 'const locales = ["fr"];', "{ locales, resolve, tags: [] }"],
  [
    "locales from an import",
    'import { locales } from "./locales.ts";',
    "{ locales, resolve, tags: [] }",
  ],
  ["tags from a binding", 'const tags = ["locales"];', '{ locales: ["fr"], resolve, tags }'],
  ["tags from a getter", "", '{ locales: ["fr"], resolve, get tags() { return ["locales"]; } }'],
  ["locales from a getter", "", '{ get locales() { return ["fr"]; }, resolve, tags: [] }'],
  ["a __proto__ in i18n", "", '{ __proto__: { tags: [] }, locales: ["fr"], resolve }'],
  ["i18n from a binding", 'const i18n = { locales: ["fr"], resolve, tags: [] };', "i18n"],
])(
  "%s evaluates the entry",
  async (_case, declarations, i18n) => {
    writeAppFile(app.path, "src/locales.ts", 'export const locales = ["fr"];');
    const name = `fallback-${crypto.randomUUID()}`;
    const options = `{ i18n: ${i18n}, style: "tanstack" }`;

    // Evaluation runs the entry, which throws: discovery fails.
    await expect(
      mountsWith(name, `${REQUIRE_ENV}\n${RESOLVE}\n${declarations}`, options)
    ).rejects.toThrow("the entry was evaluated");
  },
  30_000
);

test("a __proto__ option evaluates the entry", async () => {
  await expect(
    mountsOf(`{ __proto__: { prefix: "/shop" }, style: "tanstack" }`)
  ).rejects.toThrow("the entry was evaluated");
});

test.each([
  ["a conditional", 'process.env.SHOP ? await furin(A) : await furin(B)'],
  ["a logical expression", "(process.env.SHOP && (await furin(A))) || (await furin(B))"],
])("furin() calls under %s evaluate the entry", async (_case, mounted) => {
  const options = (prefix: string) =>
    `{ i18n: { locales: ["fr"], resolve, tags: [] }, prefix: "${prefix}", style: "tanstack" }`;
  const name = `branched-${crypto.randomUUID()}`;
  writeAppFile(
    app.path,
    `src/${name}.ts`,
    `import { furin } from "@teyik0/furin";
import Elysia from "elysia";

${REQUIRE_ENV}
${RESOLVE}

export default new Elysia().use(${mounted.replace("A", options("")).replace("B", options(""))});`
  );

  await expect(discoverFurinMounts(join(app.path, `src/${name}.ts`), app.path)).rejects.toThrow(
    "the entry was evaluated"
  );
});

// Elysia AOT also evaluates the entry, under the shell's NODE_ENV, and so does the prerender
// of SSG and ISR pages, under NODE_ENV=production: this app has SSR pages only.
test("furin build of an i18n app whose entry needs runtime env succeeds without it", async () => {
  const built = createTmpApp("cli-app");
  try {
    removeAppPath(built.path, "src/pages/blog");
    writeAppFile(
      built.path,
      "src/pages/index.tsx",
      `import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/")
  .config({ mode: "ssr" })
  .page(() => <main>Home page</main>);`
    );
    writeAppFile(
      built.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import Elysia from "elysia";

// Like an app that only has a development default: production needs its own value.
const storeId = process.env.STORE_ID || (process.env.NODE_ENV === "production" ? undefined : "demo");
if (!storeId) throw new Error("STORE_ID is required");

export default new Elysia().use(
  await furin({
    i18n: {
      locales: ["en", "fr"] as const,
      resolve: async () => ({ defaultLocale: "en", locales: ["en", "fr"] }),
      tags: ["locales"],
    },
    pagesDir: \`\${import.meta.dir}/pages\`,
    style: "tanstack",
  })
);`
    );
    // As from a shell: discovery alone sets NODE_ENV=production.
    const build = await runCli(["build", "--target", "bun"], {
      cwd: built.path,
      env: { NODE_ENV: undefined, STORE_ID: undefined },
    });

    expect(build.exitCode, `${build.stdout}${build.stderr}`).toBe(0);
    const result = await runProcess(
      [
        process.execPath,
        "-e",
        'const { default: app } = await import(process.argv[1]); const response = await app.handle(new Request("http://localhost/fr")); console.log(response.status, await response.text());',
        join(built.path, ".furin/build/bun/_furin-app.js"),
      ],
      { cwd: built.path, env: { STORE_ID: "store" }, timeoutMs: 10_000 }
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("200 ");
    expect(result.stdout).toContain("Home page");
  } finally {
    built.cleanup();
  }
}, 60_000);
