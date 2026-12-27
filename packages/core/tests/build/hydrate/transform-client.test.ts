import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pruneOrphanedImports } from "../../../src/plugin/dead-code-elimination";
import { parseModule } from "../../../src/plugin/module-transform.ts";
import { transformForClient } from "../../../src/plugin/transform-client";
import { createClientStripPlugin } from "../../../src/plugin/client-plugin.ts";
import strip from "../../../src/plugin/index.ts";
import { createTmpApp, writeAppFile } from "../../support/app-fixtures.ts";

const buildStrip = createClientStripPlugin({ mode: "build" });

/** The dev server serves a module that rethrows the failure, without the loader. */
async function expectDevBuildHides(entry: string, secret: string): Promise<void> {
  const result = await Bun.build({ entrypoints: [entry], plugins: [strip], target: "browser" });
  const output = await result.outputs[0]?.text();
  expect(output).toContain("throw new Error(");
  expect(output).not.toContain(secret);
}

describe("transformForClient", () => {
  test.each([
    "defineRoute(\"/\")?.loader(() => 'PRIVATE_OPTIONAL_STAGE')?.page(() => null)",
    "(defineRoute(\"/\"))?.loader?.(() => 'PRIVATE_OPTIONAL_STAGE').page(() => null)",
    "defineRoute(\"/\")?.config({ remountDeps: () => ['PUBLIC_REMOUNT'], privateValue: 'PRIVATE_OPTIONAL_STAGE' })?.loader(() => 'PRIVATE_OPTIONAL_STAGE')?.page(() => null)",
  ])(
    "browser builds strip optional server stages without damaging the fluent chain: %s",
    async (chain) => {
      const app = createTmpApp("cli-app");
      try {
        const entry = join(app.path, "entry.ts");
        writeAppFile(
          app.path,
          "entry.ts",
          `import { defineRoute } from "@teyik0/furin"; export const route = ${chain}; console.log(route.component);`
        );
        const build = await Bun.build({ entrypoints: [entry], target: "browser", plugins: [strip] });
        expect(build.success).toBe(true);
        const browser = (await Promise.all(build.outputs.map((output) => output.text()))).join("\n");
        expect(browser).not.toContain("PRIVATE_OPTIONAL_STAGE");
        if (chain.includes("remountDeps")) {
          expect(browser).toContain("PUBLIC_REMOUNT");
        }
      } finally {
        app.cleanup();
      }
    }
  );
  test("browser imports with a query suffix strip their route loader from the physical source file", async () => {
    const app = createTmpApp("cli-app");
    try {
      const entry = join(app.path, "entry.ts");
      writeAppFile(app.path, "entry.ts", 'import { route } from "./route.ts?revision=1"; console.log(route.component);');
      writeAppFile(app.path, "route.ts", 'import { defineRoute } from "@teyik0/furin"; export const route = defineRoute("/").loader(() => "PRIVATE_QUERY_SUFFIX").page(() => null);');
      const versionedRoute: Bun.BunPlugin = {
        name: "versioned-route",
        setup(build) {
          build.onResolve({ filter: /route\.ts\?revision=1$/ }, () => ({ path: `${join(app.path, "route.ts")}?revision=1` }));
        },
      };
      const build = await Bun.build({ entrypoints: [entry], target: "browser", plugins: [versionedRoute, strip] });
      expect(build.success).toBe(true);
      const browser = (await Promise.all(build.outputs.map((output) => output.text()))).join("\n");
      expect(browser).not.toContain("PRIVATE_QUERY_SUFFIX");
    } finally {
      app.cleanup();
    }
  });
  test("preserves a static-block DSL whose var binding is hoisted from nested control flow", () => {
    const result = transformForClient(`import { defineRoute } from "furin";
export const route = defineRoute("/").loader(() => "PRIVATE_REAL_ROUTE").page(() => null);
export class Local {
  static {
    if (globalThis.localFactory) { var defineRoute = globalThis.localFactory; }
    globalThis.customRoute = defineRoute("/").loader(() => "LOCAL_STATIC_DSL").page(() => null);
  }
}`, "route.ts", "dev");
    expect(result.code).not.toContain("PRIVATE_REAL_ROUTE");
    expect(result.code).toContain("LOCAL_STATIC_DSL");
  });

  test.each([
    { body: "let create = defineRoute; return create().loader(() => 'PRIVATE_UNSAFE_ALIAS').page(() => null);", diagnostic: "immutable", imported: "{ defineRoute }" },
    { body: "const create = Furin; return create.defineRoute(\"/\").loader(() => 'PRIVATE_UNSAFE_ALIAS').page(() => null);", diagnostic: "named import", imported: "* as Furin" },
  ])("browser builds reject unsafe factory aliases: $diagnostic", async ({ body, diagnostic, imported }) => {
    const app = createTmpApp("cli-app");
    try {
      const entry = join(app.path, "entry.ts");
      const source = `import ${imported} from "@teyik0/furin"; export const route = (() => { ${body} })(); console.log(route.component);`;
      writeAppFile(app.path, "entry.ts", source);
      expect(() => transformForClient(source, entry, "dev")).toThrow(diagnostic);
      await expect(Bun.build({ entrypoints: [entry], plugins: [buildStrip], target: "browser" })).rejects.toThrow();
      await expectDevBuildHides(entry, "PRIVATE_UNSAFE_ALIAS");
    } finally {
      app.cleanup();
    }
  });
  test("strips server stages through type-only wrapped constant factory aliases", () => {
    const result = transformForClient(`import { defineRoute } from "furin";
export const route = (() => {
  const create = defineRoute as typeof defineRoute;
  const local = create satisfies typeof defineRoute;
  return (local!()).loader(() => "PRIVATE_TYPED_ALIAS").page(() => null);
})();`, "route.ts", "dev");
    expect(result.code).not.toContain("PRIVATE_TYPED_ALIAS");
    expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(result.code)).not.toThrow();
  });
  test("a browser build strips server secrets through nested constant factory aliases", async () => {
    const app = createTmpApp("cli-app");
    try {
      const entry = join(app.path, "entry.ts");
      writeAppFile(app.path, "entry.ts", `import { defineRoute } from "@teyik0/furin";
export const route = (() => {
  const create = defineRoute;
  const local = create;
  return local().loader(() => "PRIVATE_API_KEY_LOCAL_ALIAS_123").page(() => null);
})();
console.log(route.component);`);
      const build = await Bun.build({ entrypoints: [entry], target: "browser", plugins: [strip] });
      expect(build.success).toBe(true);
      const browser = (await Promise.all(build.outputs.map((output) => output.text()))).join("\n");
      expect(browser.includes("PRIVATE_API_KEY_LOCAL_ALIAS_123")).toBe(false);
    } finally {
      app.cleanup();
    }
  });

  test("a browser build leaves out the server module behind a named loader", async () => {
    const app = createTmpApp("cli-app");
    // Its own package.json: the fixture would otherwise inherit the core
    // package's `sideEffects: false`, letting Bun drop the server module anyway.
    const furinClient: Bun.BunPlugin = {
      name: "furin-client-stub",
      setup(build) {
        build.onResolve({ filter: /^@teyik0\/furin\/client$/ }, () => ({ namespace: "stub", path: "furin" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export const defineRoute = () => ({ page: (component) => ({ component }) });",
          loader: "js",
        }));
      },
    };
    try {
      const entry = join(app.path, "src/pages/index.tsx");
      writeAppFile(app.path, "package.json", '{ "name": "named-loader-app", "type": "module" }');
      writeAppFile(app.path, "src/db.server.ts", `const url = "postgres://admin:SUPER_SECRET_PW@db.internal/app";
globalThis.connections = [url];
export const db = { query: (sql: string) => \`\${url}:\${sql}\` };`);
      writeAppFile(app.path, "src/pages/index.tsx", `import { defineRoute } from "@teyik0/furin";
import { db } from "../db.server";
const loadData = async () => ({ x: String(await db.query("secret")) });
export const route = defineRoute("/").loader(loadData).page(({ x }) => <div>{x}</div>);
console.log(route.component);`);
      const build = await Bun.build({ entrypoints: [entry], target: "browser", minify: true, plugins: [furinClient, strip] });
      expect(build.success).toBe(true);
      const browser = (await Promise.all(build.outputs.map((output) => output.text()))).join("\n");
      expect(browser.includes("SUPER_SECRET_PW")).toBe(false);
    } finally {
      app.cleanup();
    }
  });

  test("rejects a conditional factory alias before a browser build can expose its loader", async () => {
    const app = createTmpApp("cli-app");
    try {
      const entry = join(app.path, "entry.ts");
      writeAppFile(app.path, "entry.ts", `import { defineRoute } from "@teyik0/furin";
export const route = (() => {
  const create = Math.random() ? defineRoute : defineRoute;
  return create().loader(() => "PRIVATE_AMBIGUOUS_FACTORY").page(() => null);
})(); console.log(route.component);`);
      await expect(Bun.build({ entrypoints: [entry], target: "browser", plugins: [buildStrip] }))
        .rejects.toThrow();
      await expectDevBuildHides(entry, "PRIVATE_AMBIGUOUS_FACTORY");
      const source = await Bun.file(entry).text();
      expect(() => transformForClient(source, entry, "dev")).toThrow("route factory");
    } finally {
      app.cleanup();
    }
  });

  test("rejects an escaping incomplete builder before exposing downstream server code", () => {
    expect(() => transformForClient(`import { defineRoute } from "furin";
function factory() { return defineRoute("/"); }
export const route = factory().loader(() => "PRIVATE_ESCAPING_BUILDER").page(() => null);`, "route.ts", "dev"))
      .toThrow("one fluent chain");
  });

  test("a browser build retains shadowed DSLs while stripping a complete helper route", async () => {
    const app = createTmpApp("cli-app");
    try {
      const entry = join(app.path, "entry.ts");
      writeAppFile(app.path, "entry.ts", `import { defineRoute } from "@teyik0/furin";
const create = defineRoute;
export function makeRoute() {
  const nested = create;
  return nested().loader(() => "PRIVATE_HELPER_ROUTE").page(() => null);
}
function custom(create) { return create().loader(() => "LOCAL_DSL_REMAINS").page(() => null); }
export const route = makeRoute();
console.log(route.component, custom(globalThis.localFactory));`);
      const build = await Bun.build({ entrypoints: [entry], target: "browser", plugins: [strip] });
      expect(build.success).toBe(true);
      const browser = (await Promise.all(build.outputs.map((output) => output.text()))).join("\n");
      expect(browser.includes("PRIVATE_HELPER_ROUTE")).toBe(false);
      expect(browser.includes("LOCAL_DSL_REMAINS")).toBe(true);
    } finally {
      app.cleanup();
    }
  });

  test("rejects a namespace factory hidden behind lexical aliases and a computed key", () => {
    expect(() => transformForClient(`import * as Furin from "furin";
export const route = (() => {
  const namespace = Furin;
  const key = "defineRoute";
  return namespace[key]().loader(() => "PRIVATE_NAMESPACE_FACTORY").page(() => null);
})();`, "route.ts", "dev")).toThrow("named import");
  });

  test("strips loaders reached through a constant route factory alias", () => {
    const result = transformForClient(`import { defineRoute } from "furin";
      const create = defineRoute;
      export const route = create().config({ mode: "ssr" }).loader(() => ({ secret: "SERVER_SECRET" })).page(() => null);`, "route.tsx", "dev");
    expect(result.code).not.toContain("SERVER_SECRET");
    expect(result.code).not.toContain(".loader(");
    expect(result.code).toContain("create().page(");
  });
  test("preserves a spread remount policy without retaining server configuration", () => {
    const result = transformForClient(
      `import { defineRoute } from "furin";
import { secret } from "./server";
const sharedConfig = {
  serverValue: secret,
  remountDeps: ({ query }) => [query.view],
};
export const route = defineRoute("/").config({ ...sharedConfig, mode: "ssr" }).page(() => null);`,
      "route.tsx", "dev"
    );
    expect(result.code).toContain("remountDeps: ({ query }) => [query.view]");
    expect(result.code).not.toContain("./server");
    expect(result.code).not.toContain("serverValue");
    expect(result.code).not.toContain("sharedConfig");
  });

  test("a retained remount policy keeps only the client side of its isomorphic function", () => {
    const result = transformForClient(
      `import { createIsomorphicFn, defineRoute } from "furin";
import { serverKeys } from "./server";
export const route = defineRoute("/")
  .config({ remountDeps: createIsomorphicFn().server(() => serverKeys()).client(() => ["CLIENT_KEYS"]) })
  .page(() => null);`,
      "route.tsx", "dev"
    );
    expect(result.code).toContain(
      'defineRoute("/")\n  .config({ remountDeps: (() => ["CLIENT_KEYS"]) })\n  .page(() => null);'
    );
    expect(result.code).not.toContain("serverKeys");
    expect(result.code).not.toContain("./server");
  });

  test.each([
    { config: "...base, ...sharedConfig", expected: "remountDeps: () => [\"shared\"]" },
    { config: "...sharedConfig, remountDeps: () => [\"explicit\"]", expected: "remountDeps: () => [\"explicit\"]" },
    { config: "remountDeps: () => [\"explicit\"], ...sharedConfig", expected: "remountDeps: () => [\"shared\"]" },
    { config: "...sharedConfig, ...{ remountDeps: undefined }", expected: "remountDeps: undefined" },
  ])("resolves remount overrides in object spread order: $config", ({ config, expected }) => {
    const result = transformForClient(
      `import { defineRoute } from "furin";
const base = { mode: "ssr", remountDeps: () => ["base"] };
const sharedConfig = { ...base, remountDeps: () => ["shared"] };
export const route = defineRoute("/").config({ ${config} }).page(() => null);`,
      "route.tsx", "dev"
    );
    expect(result.code).toContain(`.config({ ${expected} })`);
  });

  test("keeps the remount policy of a local spread while removing server config", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { schema } from "./server";
const base = { remountDeps: () => [] };
export const route = defineRoute("/")
  .config({ ...base, mode: "ssr", query: schema })
  .loader(() => ({ secret: "SERVER_SECRET" }))
  .page(() => null);`,
      "route.tsx", "dev"
    );
    expect(result.code).toContain(".config({ remountDeps: () => [] })");
    expect(result.code).not.toContain("./server");
    expect(result.code).not.toContain("SERVER_SECRET");
  });

  test("requires an explicit policy after an unresolvable config spread", () => {
    const source = `import { defineRoute } from "furin";
import { config } from "./shared";
export const route = defineRoute("/").config({ ...config, POLICY }).page(() => null);`;
    expect(() => transformForClient(source.replace("POLICY", "mode: 'ssr'"), "route.tsx", "dev"))
      .toThrow("declare remountDeps after dynamic spreads");
    expect(transformForClient(source.replace("POLICY", "remountDeps: () => []"), "route.tsx", "dev").code)
      .toContain(".config({ remountDeps: () => [] })");
  });

  test("rejects a route builder split across variables before exposing its loader", () => {
    expect(() => transformForClient(
      'import { defineRoute } from "furin"; const builder = defineRoute("/").config({ mode: "ssr" }); export const route = builder.loader(() => ({ secret: "PRIVATE_MARKER" })).page(() => null);',
      "route.tsx", "dev"
    )).toThrow("one fluent chain");
  });

  test("rejects calculated builder methods before exposing server code", () => {
    expect(() => transformForClient(
      'import { defineRoute } from "furin"; export const route = defineRoute("/").config({ mode: "ssr" })["loader"](() => ({ secret: "PRIVATE_MARKER" })).page(() => null);',
      "route.tsx", "dev"
    )).toThrow("static builder methods");
  });

  test("rejects namespace route factories that cannot be stripped safely", () => {
    expect(() => transformForClient(
      'import * as Furin from "furin"; export const route = Furin.defineRoute("/").config({ mode: "ssr" }).loader(() => ({ secret: "PRIVATE_MARKER" })).page(() => null);',
      "route.tsx", "dev"
    )).toThrow("named import");
  });

  test.each([
    "remountDeps",
    "remountDeps: selectIdentity",
    "remountDeps({ params }) { return [params.id]; }",
    "['remountDeps']: selectIdentity",
  ])("preserves a %s declaration in client config", (declaration) => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
const remountDeps = ({ params }) => [params.id];
const selectIdentity = remountDeps;
export const route = defineRoute("/")
  .config({ mode: "ssr", ${declaration} })
  .page(() => null);`,
      "route.tsx", "dev"
    );
    expect(result.code).toContain(`.config({ ${declaration} })`);
    expect(result.code).not.toContain("serverLayout");
  });

  test("keeps remount dependencies while removing server config and its imports", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { schema, secret } from "./server";
import { documentKey } from "./identity";
export const route = defineRoute("/")
  .config({ mode: "ssr", params: schema,
    remountDeps: ({ params }) => [documentKey(params.id)] })
  .loader(() => ({ secret }))
  .page(() => null);`,
      "route.tsx", "dev"
    );
    expect(result.code).toContain(".config({ remountDeps: ({ params }) => [documentKey(params.id)] })");
    expect(result.code).toContain('from "./identity"');
    expect(result.code).not.toContain("./server");
    expect(result.code).not.toContain("params: schema");
  });

  test("removes server stages and rewrites the builder import", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { secret } from "./db";
const Page = () => null;
export const route = defineRoute("/")
  .config({ mode: "ssr", params: schema })
  .loader(() => ({ secret }))
  .head(({ secret }) => ({ meta: [{ title: secret }] }))
  .page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('from "@teyik0/furin/client"');
    expect(result.code).toContain(".page(Page)");
    expect(result.code).not.toContain(".config(");
    expect(result.code).not.toContain(".loader(");
    expect(result.code).not.toContain(".head(");
    expect(result.code).not.toContain("./db");
    expect(result.code).toContain("import.meta.hot.accept");
    expect(result.code).toContain('"route.tsx"');
    expect(result.removedServerCode).toBe(true);
  });

  test.each([
    {
      name: "named const loader",
      source: `import { db } from "../db.server";
const query = "PRIVATE_QUERY";
const loadData = async () => ({ x: String(await db.query(query)) });
export const route = defineRoute("/").loader(loadData).page(({ x }) => <div>{x}</div>);`,
    },
    {
      name: "function declaration head",
      source: `import { db } from "../db.server";
function head() { return { meta: [{ title: db.title("PRIVATE_QUERY") }] }; }
export const route = defineRoute("/").head(head).page(() => null);`,
    },
    {
      name: "object method request loader",
      source: `import { db } from "../db.server";
const api = { load: () => db.query("PRIVATE_QUERY"), label: "PRIVATE_QUERY" };
export const route = defineRoute("/").requestLoader(api.load).page(() => null);`,
    },
    {
      name: "destructured loader",
      source: `import { db } from "../db.server";
const { load } = { load: () => db.query("PRIVATE_QUERY") };
export const route = defineRoute("/").loader(load).page(() => null);`,
    },
    {
      name: "imported helper behind a local loader",
      source: `import { readSecret } from "../db.server";
async function loadData() { return { x: await readSecret("PRIVATE_QUERY") }; }
export const route = defineRoute("/").loader(loadData).page(({ x }) => <div>{x}</div>);`,
    },
  ])("removes server code only reachable from a $name", ({ source }) => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";\n${source}`,
      "route.tsx", "dev"
    );
    expect(result.code).not.toContain("PRIVATE_QUERY");
    expect(result.code).not.toContain("db.server");
    expect(result.code).toContain(".page(");
  });

  test("a local declaration reusing a stripped binding name does not retain it", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { db } from "../db.server";
const loadData = () => db.query("PRIVATE_QUERY");
function Page({ loadData }, [db] = []) {
  try { return <p>public</p>; } catch (db) { return null; }
}
export const route = defineRoute("/").loader(loadData).page(Page);`,
      "route.tsx", "dev"
    );
    expect(result.code).not.toContain("PRIVATE_QUERY");
    expect(result.code).not.toContain("db.server");
  });

  test("a page parameter shadowing a server import does not retain the import", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { users } from "../schema.server";
export const route = defineRoute("/")
  .config({ mode: "ssr" })
  .loader(async () => ({ users: [String(users.table)] }))
  .page(({ users }) => <ul>{users.map((user) => <li key={user}>{user}</li>)}</ul>);`,
      "route.jsx", "dev"
    );
    expect(result.code).not.toContain("schema.server");
    expect(result.code).toContain("users.map(");
  });

  test("removes a class only a stripped loader used, with its server import", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { db } from "../db.server";
class Repo {
  static all() { return db.all("PRIVATE_QUERY"); }
}
export const route = defineRoute("/").loader(() => ({ rows: Repo.all() })).page(() => null);`,
      "route.jsx", "dev"
    );
    expect(result.code).not.toContain("PRIVATE_QUERY");
    expect(result.code).not.toContain("db.server");
  });

  test.each([
    [
      "an exported declaration",
      "export async function loadPosts() { return pool.query(); }",
      "loadPosts",
    ],
    [
      "an export list",
      "async function loadPosts() { return pool.query(); } export { loadPosts };",
      "loadPosts",
    ],
    [
      "helpers that call each other",
      "function even(n) { return n ? odd(n - 1) : pool.query(); } function odd(n) { return even(n); }",
      "() => even(2)",
    ],
  ])("a server loader leaves the client module when it is reached through %s", (_, helper, loader) => {
    const { code } = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { pool } from "../db";
${helper}
export const route = defineRoute("/posts").loader(${loader}).page(() => <p>posts</p>);`,
      "/app/src/routes/posts.tsx",
      "build"
    );

    expect(code).not.toContain("pool");
    expect(code).not.toContain("../db");
    expect(code).toContain("export const route");
  });

  test.each([
    ["{ pool /* server, only */, label }", "label"],
    ["{ label, pool /* server, only */ }", "label"],
    ["label, { pool }", "label"],
    ["pool, { other, label }", "label"],
    ["label, * as pool", "label"],
    ["pool, * as label", "label.text"],
  ])("import %s keeps only the binding the page uses", (specifiers, used) => {
    const { code } = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import ${specifiers} from "../shared";
export const route = defineRoute("/").loader(() => pool.query()).page(() => <p>{${used}}</p>);`,
      "/app/src/routes/index.tsx",
      "build"
    );

    expect(code).not.toContain("pool");
    const imports = new Bun.Transpiler({ loader: "tsx" }).scan(code).imports;
    expect(imports.map((entry) => entry.path)).toContain("../shared");
  });

  test("a route keeps the exports its page or nothing in the module uses", () => {
    const { code } = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
export const format = (value) => value.trim();
export const unused = "KEEP_UNUSED";
const pageSize = 20, secret = "PRIVATE";
export { pageSize as size };
export const route = defineRoute("/").loader(() => format(secret) + pageSize).page(({ name }) => <p>{format(name)}{pageSize}</p>);`,
      "/app/src/routes/index.tsx",
      "build"
    );

    expect(code).toContain("export const format");
    expect(code).toContain("KEEP_UNUSED");
    expect(code).toContain("export { pageSize as size }");
    expect(code).not.toContain("PRIVATE");
  });

  test("keeps module bindings that were already unreferenced before stripping", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { register } from "./registry";
const sideEffect = register("KEEP_SIDE_EFFECT");
const unusedHelper = () => "KEEP_UNUSED_HELPER";
const loadData = () => ({ value: "PRIVATE_VALUE" });
export const route = defineRoute("/").loader(loadData).page(() => null);`,
      "route.tsx", "dev"
    );
    expect(result.code).toContain("KEEP_SIDE_EFFECT");
    expect(result.code).toContain("KEEP_UNUSED_HELPER");
    expect(result.code).not.toContain("PRIVATE_VALUE");
  });

  test("removes a binding only a stripped stage used, even when its initializer has side effects", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { makeStripe } from "../mk.server";
const stripe = makeStripe("PRIVATE_INIT");
export const route = defineRoute("/c")
  .config({ mode: "ssr" })
  .loader(() => ({ v: stripe.key.length }))
  .page(() => <div />);`,
      "route.tsx", "dev"
    );
    expect(result.code).not.toContain("PRIVATE_INIT");
    expect(result.code).not.toContain("mk.server");
  });

  test("annotates route components with their client hook signature", () => {
    const result = transformForClient(
      `import { useRef, useState } from "react";
import { defineRoute } from "@teyik0/furin";
function Page() {
  const ref = useRef(null);
  const [count] = useState(0);
  return <output ref={ref}>{count}</output>;
}
export const route = defineRoute("/").loader(() => useServerValue()).page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('Symbol.for("furin.hmr.hook-signature")');
    expect(result.code).toContain('["useRef{ref}","useState{[count](0)}"]');
    expect(result.code).not.toContain("useServerValue");
  });

  test("a same-file custom hook contributes its own hooks to the component signature", () => {
    const signature = (hookBody: string): string => {
      const code = transformForClient(
        `import { useEffect, useState } from "react";
import { defineRoute } from "@teyik0/furin";
function useCounter() { ${hookBody} }
const useTwice = () => useCounter() + useCounter();
function Page() {
  const c = useTwice();
  return <output>{c}</output>;
}
export const route = defineRoute("/").page(Page);`,
        "route.tsx", "dev"
      ).code;
      return code.match(/hook-signature"\), \{\s+configurable: true,\s+value: (.+),/u)?.[1] ?? "";
    };

    const v1 = signature("const [a] = useState(0); return a;");
    const v2 = signature(
      "const [a] = useState(0); const [b] = useState(1); useEffect(() => {}); return a + b;"
    );
    expect(v1).toBe(
      '["useTwice{c}[useCounter{}[useState{[a](0)}],useCounter{}[useState{[a](0)}]]"]'
    );
    expect(v2).not.toBe(v1);
  });

  test("re-evaluating a route after an imported custom hook changed remounts its component", async () => {
    const app = createTmpApp("cli-app");
    const hot = { accept: () => undefined, data: {} };
    Object.assign(globalThis, { __furinTestHot: hot });
    try {
      writeAppFile(app.path, "hooks.ts", "export function useCounter() { return 1; }");
      const route = (text: string) => `import { defineRoute } from "@teyik0/furin";
import { useCounter } from "./hooks";
function Page() {
  const c = useCounter();
  return <output>${text}{c}</output>;
}
export const route = defineRoute("/").page(Page);`;
      let evaluation = 0;
      // Evaluates the module Bun would serve; the fake `import.meta.hot` keeps its `data`.
      const signature = async (source: string): Promise<unknown> => {
        evaluation += 1;
        const code = new Bun.Transpiler({ loader: "tsx" }).transformSync(
          transformForClient(source, "route.tsx", "dev").code.replaceAll(
            "import.meta.hot",
            "globalThis.__furinTestHot"
          )
        );
        writeAppFile(app.path, `route-${evaluation}.js`, code);
        const module = await import(join(app.path, `route-${evaluation}.js`));
        return module.route.component[Symbol.for("furin.hmr.hook-signature")];
      };

      const initial = await signature(route("v1"));
      // Bun re-evaluates the unchanged route when a module it imports changes.
      const afterHookEdit = await signature(route("v1"));
      expect(afterHookEdit).not.toEqual(initial);
      // A later component-only edit keeps the state of that remount.
      expect(await signature(route("v2"))).toEqual(afterHookEdit);
    } finally {
      Reflect.deleteProperty(globalThis, "__furinTestHot");
      app.cleanup();
    }
  });

  test("a production build emits no HMR boundary and fingerprints no server imports", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { readPosts } from "./missing-server-module";
function Page({ posts }) {
  return <output>{posts.length}</output>;
}
export const route = defineRoute("/").loader(() => ({ posts: readPosts() })).page(Page);`,
      "route.tsx",
      "build"
    );
    expect(result.code).not.toContain("import.meta.hot");
    expect(result.code).not.toContain("missing-server-module");
    expect(result.code).toContain(".page(Page)");
  });

  test("keeps the HMR data signature stable for component-only edits", () => {
    const transform = (componentMessage: string, loaderMessage: string) =>
      transformForClient(
        `import { defineRoute } from "@teyik0/furin";
function Page({ message }) {
  return <output>${componentMessage}: {message}</output>;
}
export const route = defineRoute("/")
  .loader(() => ({ message: "${loaderMessage}" }))
  .page(Page);`,
        "route.tsx", "dev"
      ).code;
    const signature = (code: string): string => {
      const value = code.match(/const previousDataSignature = "([^"]+)"/u)?.[1];
      if (!value) {
        throw new Error("Expected an emitted HMR data signature");
      }
      return value;
    };

    const initial = signature(transform("component-v1", "loader-v1"));
    expect(signature(transform("component-v2", "loader-v1"))).toBe(initial);
    expect(signature(transform("component-v2", "loader-v2"))).not.toBe(initial);
  });

  test("changes the HMR data signature when a referenced loader helper changes", () => {
    const transform = (loaderMessage: string) =>
      transformForClient(
        `import { defineRoute } from "@teyik0/furin";
function loadData() {
  return { message: "${loaderMessage}" };
}
function Page({ message }) {
  return <output>{message}</output>;
}
export const route = defineRoute("/").loader(loadData).page(Page);`,
        "route.tsx", "dev"
      ).code;
    const signature = (code: string): string =>
      code.match(/const previousDataSignature = "([^"]+)"/u)?.[1] ?? "";

    expect(signature(transform("loader-v2"))).not.toBe(signature(transform("loader-v1")));
  });

  test("ignores intrinsic JSX tags while tracking member-expression components in loader data", () => {
    const signature = (inputValue: string, componentValue: string): string =>
      transformForClient(
        `import { defineRoute } from "@teyik0/furin";
const input = "${inputValue}";
const widget = { Input: () => <span>${componentValue}</span> };
export const route = defineRoute("/")
  .loader(() => ({ content: <><input /><widget.Input /></> }))
  .page(({ content }) => content);`,
        "route.tsx", "dev"
      ).code.match(/const previousDataSignature = "([^"]+)"/u)?.[1] ?? "";

    const initial = signature("before", "before");
    expect(initial).not.toBe("");
    expect(signature("after", "before")).toBe(initial);
    expect(signature("before", "after")).not.toBe(initial);
  });

  test("changes the HMR data signature when an isomorphic server branch changes", () => {
    const transform = (serverMessage: string) =>
      transformForClient(
        `import { createIsomorphicFn, defineRoute } from "@teyik0/furin";
const loadMessage = createIsomorphicFn()
  .server(() => "${serverMessage}")
  .client(() => "client");
function Page({ message }) {
  return <output>{message}</output>;
}
export const route = defineRoute("/")
  .loader(() => ({ message: loadMessage() }))
  .page(Page);`,
        "route.tsx", "dev"
      ).code;
    const signature = (code: string): string =>
      code.match(/const previousDataSignature = "([^"]+)"/u)?.[1] ?? "";

    expect(signature(transform("server-v2"))).not.toBe(signature(transform("server-v1")));
  });

  test.each([
    [
      "class",
      (message: string) =>
        `class Loader { static load() { return { message: "${message}" }; } }
const loadData = Loader.load;`,
    ],
    [
      "destructured binding",
      (message: string) =>
        `const { loadData } = { loadData: () => ({ message: "${message}" }) };`,
    ],
    [
      "named default export",
      (message: string) =>
        `export default function loadData() { return { message: "${message}" }; }`,
    ],
  ])("tracks a module-scope %s used by a loader", (_name, helperSource) => {
    const transform = (loaderMessage: string) =>
      transformForClient(
        `import { defineRoute } from "@teyik0/furin";
${helperSource(loaderMessage)}
function Page({ message }) {
  return <output>{message}</output>;
}
export const route = defineRoute("/").loader(loadData).page(Page);`,
        "route.tsx", "dev"
      ).code;
    const signature = (code: string): string =>
      code.match(/const previousDataSignature = "([^"]+)"/u)?.[1] ?? "";

    expect(signature(transform("loader-v2"))).not.toBe(signature(transform("loader-v1")));
  });

  test("ignores non-reference and shadowed identifiers in loader dependencies", () => {
    const transform = (componentMessage: string) =>
      transformForClient(
        `import { defineRoute } from "@teyik0/furin";
const message = "${componentMessage}";
const value = "${componentMessage}";
const helper = "${componentMessage}";
function loadData() {
  const helper = "loader";
  return { message: ({ value: "stable" }).value + helper };
}
function Page() {
  return <output>{message + value}</output>;
}
export const route = defineRoute("/").loader(loadData).page(Page);`,
        "route.tsx", "dev"
      ).code;
    const signature = (code: string): string =>
      code.match(/const previousDataSignature = "([^"]+)"/u)?.[1] ?? "";

    expect(signature(transform("component-v2"))).toBe(signature(transform("component-v1")));
  });

  test("tracks transitive loader imports while ignoring a root component edit", () => {
    const app = createTmpApp("cli-app");
    try {
      const filename = join(app.path, "src/pages/root.tsx");
      const source = (version: string, imported: string) => `
import { defineRootRoute } from "@teyik0/furin";
import { ${imported} as loadData } from "../lib/loader";
export const route = defineRootRoute()
  .loader(loadData)
  .layout(({ children }) => <html><body className="${version}">{children}</body></html>);`;
      writeAppFile(app.path, "src/pages/root.tsx", source("v1", "loadData"));
      writeAppFile(app.path, "src/lib/loader.ts", 'export { loadData, otherLoader } from "./data";');
      writeAppFile(app.path, "src/lib/data.ts", `export const loadData = () => ({ message: "v1" });
export const otherLoader = () => ({ message: "other" });`);
      const signature = (version: string, imported: string) => {
        const output = transformForClient(source(version, imported), filename, "dev").code;
        return output.match(/const previousDataSignature = "([^"]+)"/u)?.[1];
      };

      const initial = signature("v1", "loadData");
      expect(initial).toStartWith("imports:");
      expect(signature("v2", "loadData")).toBe(initial);
      expect(signature("v2", "otherLoader")).not.toBe(initial);

      writeAppFile(app.path, "src/lib/data.ts", `export const loadData = () => ({ message: "v2" });
export const otherLoader = () => ({ message: "other" });`);
      expect(signature("v2", "loadData")).not.toBe(initial);
    } finally {
      app.cleanup();
    }
  });

  test("refreshes data when an imported loader reads an export from its route", () => {
    const app = createTmpApp("cli-app");
    try {
      const source = `import { defineRoute } from "@teyik0/furin";
import { loadData } from "../lib/loader";
export const message = "v1";
export const route = defineRoute("/").loader(loadData).page(({ message }) => <p>{message}</p>);`;
      writeAppFile(app.path, "src/pages/index.tsx", source);
      writeAppFile(app.path, "src/lib/loader.ts", `import { message } from "../pages/index";
export const loadData = () => ({ message });`);

      const output = transformForClient(source, join(app.path, "src/pages/index.tsx"), "dev");
      expect(output.code).toContain('const previousDataSignature = "external:');
    } finally {
      app.cleanup();
    }
  });

  test("does not traverse package internals when fingerprinting loader imports", () => {
    const app = createTmpApp("cli-app");
    try {
      writeAppFile(app.path, "node_modules/hmr-loader/package.json", '{"main":"index.ts"}');
      writeAppFile(app.path, "node_modules/hmr-loader/index.ts", 'export { loadData } from "missing-peer";');
      const output = transformForClient(
        `import { defineRoute } from "@teyik0/furin";
import { loadData } from "hmr-loader";
export const route = defineRoute("/").loader(loadData).page(() => null);`,
        join(app.path, "src/pages/index.tsx"), "dev"
      );
      expect(output.code).toContain('const previousDataSignature = "imports:');
    } finally {
      app.cleanup();
    }
  });

  test("conservatively refreshes data when a loader import cannot be resolved", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { loadData } from "./loader";
function Page({ message }) {
  return <output>{message}</output>;
}
export const route = defineRoute("/").loader(loadData).page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('const previousDataSignature = "external:');
    expect(result.code).toContain('previousDataSignature.startsWith("external:")');
  });

  test("rechecks imports when config and loader share a local dependency", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { loadData } from "./loader";
const shared = () => loadData();
function Page({ message }) {
  return <output>{message}</output>;
}
export const route = defineRoute("/")
  .config({ query: shared })
  .loader(shared)
  .page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('const previousDataSignature = "external:');
  });

  test("tracks dependencies referenced by a destructuring default", () => {
    const transform = (loaderMessage: string) =>
      transformForClient(
        `import { defineRoute } from "@teyik0/furin";
function fallbackLoader() {
  return { message: "${loaderMessage}" };
}
const { loadData = fallbackLoader } = {};
function Page({ message }) {
  return <output>{message}</output>;
}
export const route = defineRoute("/").loader(loadData).page(Page);`,
        "route.tsx", "dev"
      ).code;
    const signature = (code: string): string =>
      code.match(/const previousDataSignature = "([^"]+)"/u)?.[1] ?? "";

    expect(signature(transform("loader-v2"))).not.toBe(signature(transform("loader-v1")));
  });

  test("ignores imported identifiers used only in TypeScript type positions", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import type { LoaderData } from "./loader-types";
function loadData(value: LoaderData): LoaderData {
  const data: LoaderData = value as LoaderData;
  return data;
}
function Page({ message }: LoaderData) {
  return <output>{message}</output>;
}
export const route = defineRoute("/").loader(loadData).page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).not.toContain('const previousDataSignature = "external:');
  });

  test("tracks runtime defaults inside TypeScript parameter properties", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { importedDefault } from "./loader";
class LoaderInput {
  constructor(public value = importedDefault()) {}
}
function loadData() {
  return { message: new LoaderInput().value };
}
function Page({ message }: { message: string }) {
  return <output>{message}</output>;
}
export const route = defineRoute("/").loader(loadData).page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('const previousDataSignature = "external:');
  });

  test("tracks imported decorators on TypeScript parameter properties", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { importedDecorator } from "./loader";
class LoaderInput {
  constructor(@importedDecorator public value: string) {}
}
function loadData() {
  return { message: new LoaderInput("value").value };
}
function Page({ message }: { message: string }) {
  return <output>{message}</output>;
}
export const route = defineRoute("/").loader(loadData).page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('const previousDataSignature = "external:');
  });

  test("limits the hook signature to the route component", () => {
    const result = transformForClient(
      `import { useEffect, useMemo, useState } from "react";
import { defineRoute } from "@teyik0/furin";
function Helper() {
  useEffect(() => undefined, []);
}
function Child() {
  useMemo(() => 1, []);
  return null;
}
function Page() {
  const [count] = useState(0);
  return <Child>{count}</Child>;
}
export const route = defineRoute("/").page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('["useState{[count](0)}"]');
    expect(result.code).not.toContain('["useEffect","useMemo","useState"]');
  });

  test("changes the hook signature when same-named hook callsites are reordered", () => {
    const transform = (declarations: string) =>
      transformForClient(
        `import { useState } from "react";
import { defineRoute } from "@teyik0/furin";
function Page() {
${declarations}
  return null;
}
export const route = defineRoute("/").page(Page);`,
        "route.tsx", "dev"
      ).code;
    const signature = (code: string): string[] => {
      const value = code.match(/value: (\[[^\n]+\])/u)?.[1];
      if (!value) {
        throw new Error("Expected an emitted hook signature");
      }
      return JSON.parse(value) as string[];
    };

    const first = signature(
      transform('  const [first] = useState("first");\n  const [second] = useState("second");')
    );
    const reordered = signature(
      transform('  const [second] = useState("second");\n  const [first] = useState("first");')
    );

    expect(first).toEqual(['useState{[first]("first")}', 'useState{[second]("second")}']);
    expect(reordered).not.toEqual(first);
  });

  test("renders an imported route component through React Fast Refresh", () => {
    const route = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { ImportedPage } from "../components/imported-page";
export const route = defineRoute("/").page(ImportedPage);`,
      "/app/pages/index.tsx", "dev"
    );

    expect(route.code).toContain(
      "import.meta.hot ? (props) => __furinCreateElement(ImportedPage, props) : ImportedPage"
    );
    expect(route.code).toContain("value: []");
  });

  test("avoids collisions with the injected React helper binding", () => {
    const route = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { Page } from "../components/page";
const __furinCreateElement = "existing";
export const route = defineRoute("/").page(Page);`,
      "/app/pages/index.tsx", "dev"
    );

    expect(route.code).toContain(
      'import { createElement as __furinCreateElement_1 } from "react"'
    );
    expect(route.code).toContain(
      "import.meta.hot ? (props) => __furinCreateElement_1(Page, props) : Page"
    );
  });

  test("renders an imported namespace route component through React Fast Refresh", () => {
    const route = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import * as Pages from "../components/pages";
export const route = defineRoute("/").page(Pages.Page);`,
      "/app/pages/index.tsx", "dev"
    );

    expect(route.code).toContain(
      "import.meta.hot ? (props) => __furinCreateElement(Pages.Page, props) : Pages.Page"
    );
    expect(route.code).toContain("value: []");
  });

  test("collects hooks from an inline memo route component", () => {
    const route = transformForClient(
      `import { memo, useState } from "react";
import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/").page(memo(function Page() {
  const [count] = useState(0);
  return <output>{count}</output>;
}));`,
      "/app/pages/index.tsx", "dev"
    );

    expect(route.code).toContain('value: ["useState{[count](0)}"]');
  });

  test("recognizes a React default imported through a named specifier", () => {
    const route = transformForClient(
      `import { default as React, useState } from "react";
import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/").page(React.memo(function Page() {
  const [count] = useState(0);
  return <output>{count}</output>;
}));`,
      "/app/pages/index.tsx", "dev"
    );

    expect(route.code).toContain('value: ["useState{[count](0)}"]');
  });

  test.each(["forwardRef", "memo"])(
    "collects hooks from a named route component passed to %s",
    (wrapper) => {
      const route = transformForClient(
        `import { ${wrapper}, useState } from "react";
import { defineRoute } from "@teyik0/furin";
function Page() {
  const [count] = useState(0);
  return <output>{count}</output>;
}
export const route = defineRoute("/").page(${wrapper}(Page));`,
        "/app/pages/index.tsx", "dev"
      );

      expect(route.code).toContain('value: ["useState{[count](0)}"]');
    }
  );

  test("resolves the route component binding in module scope", () => {
    const route = transformForClient(
      `import { useEffect } from "react";
import { defineRoute } from "@teyik0/furin";
import { Page } from "../components/page";
function helper() {
  function Page() {
    useEffect(() => undefined, []);
    return null;
  }
  return Page;
}
export const route = defineRoute("/").page(Page);`,
      "/app/pages/index.tsx", "dev"
    );

    expect(route.code).toContain(
      "import.meta.hot ? (props) => __furinCreateElement(Page, props) : Page"
    );
    expect(route.code).not.toContain('value: ["useEffect{}"]');
  });

  test("rejects a helper returning a factory that could hide downstream server stages", () => {
    expect(() => transformForClient(
      `import { defineRoute } from "@teyik0/furin";
export function helper() {
  return defineRoute;
}`,
      "helper.ts", "dev"
    )).toThrow("cannot escape");
  });

  test.each(["furin", "@teyik0/furin"])("rewrites separate document imports from %s", (moduleName) => {
    const result = transformForClient(
      `import { HeadContent as Head, Scripts } from "${moduleName}";
import { defineRootRoute } from "${moduleName}";
export const route = defineRootRoute().config({ mode: "ssr" }).layout(({ children }) =>
  <html><head><Head /></head><body>{children}<Scripts /></body></html>);`,
      "root.tsx", "dev"
    );

    expect(result.code).not.toContain(`from "${moduleName}"`);
    expect(result.code).toContain(`from "${moduleName}/client"`);
    expect(result.code).toContain("<Head />");
    expect(result.code).toContain("<Scripts />");
  });

  test("supports an aliased defineRoute import", () => {
    const result = transformForClient(
      `import { defineRoute as routeBuilder } from "furin";
const Page = () => null;
export const route = routeBuilder().config({ mode: "ssg" }).page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('from "furin/client"');
    expect(result.code).toContain("routeBuilder().page(Page)");
    expect(result.code).not.toContain("mode");
  });

  test("eliminates an import used only by config", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { cacheTags } from "./tags";
const Page = () => null;
export const route = defineRoute("/").config({ mode: "ssr", tags: cacheTags }).page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).not.toContain("./tags");
    expect(result.code).toContain("defineRoute(\"/\").page(Page)");
  });

  test("preserves imports referenced by the terminal component", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import { loaderOnly, Page } from "./feature";
export const route = defineRoute("/")
  .loader(() => ({ loaderOnly }))
  .page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('import { Page } from "./feature"');
    expect(result.code).not.toContain("loaderOnly");
  });

  test("preserves a CSS module binding referenced by JSX", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
import styles from "./styles.module.css";
const Page = () => <main className={styles.color}>CSS module</main>;
export const route = defineRoute("/").config({ mode: "ssr" }).page(Page);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('import styles from "./styles.module.css"');
    expect(result.code).toContain("className={styles.color}");
  });

  test("keeps every declaration of a name the page reads", () => {
    const { code } = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
var [serverValue, title] = ["private", "public"];
var title;
export const route = defineRoute("/").loader(() => serverValue).page(() => <p>{title}</p>);`,
      "route.tsx",
      "dev"
    );

    expect(code).toContain('"public"');
  });

  test("does not transform a shadowed local factory", () => {
    const result = transformForClient(
      `import { defineRoute } from "@teyik0/furin";
function local(defineRoute) {
  return defineRoute("/").loader(() => "local").page(() => null);
}
export const route = defineRoute("/").page(() => null);`,
      "route.tsx", "dev"
    );

    expect(result.code).toContain('.loader(() => "local")');
    expect(result.code).toContain('from "@teyik0/furin/client"');
  });

  test("leaves unrelated code unchanged", () => {
    const result = transformForClient("export const value = 1;", "module.ts", "dev");

    expect(result.code).toContain("value = 1");
    expect(result.code).not.toContain("import.meta.hot.accept");
    expect(result.removedServerCode).toBe(false);
  });

  test("supports CRLF source", () => {
    const result = transformForClient(
      'import { defineRoute } from "@teyik0/furin";\r\nexport const route = defineRoute("/").loader(() => ({})).page(() => null);\r\n',
      "route.tsx", "dev"
    );

    expect(result.code).not.toContain(".loader(");
    expect(result.code).toContain(".page(");
  });

  test("passes declaration files through", () => {
    const code = "declare module 'furin' { interface Route {} }";
    expect(transformForClient(code, "furin-env.d.ts", "dev")).toEqual({
      code,
      removedServerCode: false,
    });
  });

  test("throws on invalid source", () => {
    expect(() => transformForClient("<<<invalid>>>", "bad.tsx", "dev")).toThrow();
  });
});

describe("pruneOrphanedImports", () => {
  test("preserves module initialization when named bindings become unused", () => {
    const module = parseModule('import { secret } from "./db";\nexport const value = 1;', "db.ts");

    pruneOrphanedImports(module);

    expect(module.source.toString()).toContain('import "./db"');
  });
});
