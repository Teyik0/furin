import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildApp, generateRouteTypes } from "../../src/build/index.ts";
import { createTmpApp, keyPagesForPrefix, writeAppFile } from "../support/app-fixtures.ts";
import { getFreePort } from "../support/hmr.ts";
import { waitForHttp } from "../support/http.ts";
import { runCli, runProcess, startProcess } from "../support/process.ts";

test.each(["bun", "vercel"] as const)(
  "%s releases import-time database locks before AOT and prerenders an in-memory Eden app",
  async (target) => {
    const app = createApiPrerenderApp("ssg");
    try {
      writeAppFile(
        app.path,
        "src/api.ts",
        `import Elysia from "elysia";
import { Database } from "bun:sqlite";
const database = new Database(${JSON.stringify(join(app.path, "exclusive.db"))});
database.exec("PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE IF NOT EXISTS messages (message TEXT); BEGIN EXCLUSIVE");
export const api = new Elysia({ name: "locked-api" })
  .get("/api/message", () => database.query("SELECT 'In-memory API' AS message").get());`
      );
      writeAppFile(
        app.path,
        "src/server.ts",
        `import Elysia from "elysia";
import { furin } from "@teyik0/furin";
import { api } from "./api";
export default new Elysia({ name: "served-app" }).use(api).use(await furin({ style: "tanstack", pagesDir: import.meta.dir + "/pages" }));`
      );
      writeAppFile(
        app.path,
        "src/eden.ts",
        `import { treaty } from "@elysia/eden";
import { api } from "./api";
export const client = treaty(api);`
      );
      writeAppFile(
        app.path,
        "src/pages/index.tsx",
        `import { defineRoute } from "@teyik0/furin";
import { client } from "../eden";
export const route = defineRoute("/")
  .config({ mode: "ssg", tags: ["locked"] })
  .staticParams(() => [{}])
  .loader(async () => {
    const { data, error } = await client.api.message.get();
    if (error) throw error;
    return data;
  })
  .page(({ message }) => <main>{message}</main>);`
      );
      writeAppFile(
        app.path,
        "src/pages/live.tsx",
        `import { defineRoute } from "@teyik0/furin";
import { client } from "../eden";
export const route = defineRoute("/live")
  .config({ mode: "ssr" })
  .loader(async () => {
    const { data, error } = await client.api.message.get();
    if (error) throw error;
    return data;
  })
  .page(({ message }) => <main>{message}</main>);`
      );

      const build = await runCli(
        ["build", "--target", target, ...(target === "bun" ? ["--output", "app"] : [])],
        { cwd: app.path }
      );
      expect(build.exitCode, `${build.stderr}\n${build.stdout}`).toBe(0);
      const snapshot = await Bun.file(
        join(
          app.path,
          target === "bun"
            ? ".furin/build/bun/furin-prerender.json"
            : ".vercel/output/functions/index-ssg.prerender-fallback.html"
        )
      ).text();
      expect(snapshot).toContain("In-memory API");
      const manifest = await Bun.file(join(app.path, ".furin/build/manifest.json")).json();
      expect(manifest.routes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pattern: "/",
            mode: "ssg",
            hasLayout: true,
            hasStaticParams: true,
          }),
        ])
      );
      expect(await Bun.file(join(app.path, "furin-env.d.ts")).text()).toContain("locked");
      const runtime = await runProcess(
        [
          process.execPath,
          "-e",
          `
const { default: app } = await import(process.argv[1]);
for (const path of ["/", "/live", "/api/message"]) {
  const request = new Request("http://localhost" + path);
  const response = await (app.handle ? app.handle(request) : app.fetch(request));
  const body = await response.text();
  if (response.status !== 200 || !body.includes("In-memory API")) throw new Error(path + ": " + response.status + " " + body);
}
process.exit(0);`,
          join(
            app.path,
            target === "bun"
              ? ".furin/build/bun/app.js"
              : ".vercel/output/functions/__server.func/index.js"
          ),
        ],
        {
          cwd: app.path,
          env: { NODE_ENV: "production" },
          timeoutMs: 10_000,
        }
      );
      expect(runtime.exitCode, `${runtime.stderr}\n${runtime.stdout}`).toBe(0);
    } finally {
      app.cleanup();
    }
  },
  30_000
);

test("failed route configuration discovery can run again without acquiring application locks", async () => {
  const app = createApiPrerenderApp("ssg");
  const databasePath = join(app.path, "failed-discovery.db");
  try {
    writeAppFile(
      app.path,
      "src/api.ts",
      `import Elysia from "elysia";
import { Database } from "bun:sqlite";
const database = new Database(${JSON.stringify(databasePath)});
database.exec("CREATE TABLE IF NOT EXISTS messages (message TEXT); BEGIN EXCLUSIVE");
export const api = new Elysia().get("/api/message", () => ({ message: "In-memory API" }));`
    );
    const pagePath = join(app.path, "src/pages/index.tsx");
    const page = await Bun.file(pagePath).text();
    writeAppFile(
      app.path,
      "src/pages/index.tsx",
      page.replace('.config({ mode: "ssg"', '.config({ mode: (() => { throw new Error("discovery regression"); })()')
    );
    const options = {
      apps: [{ pagesDir: "src/pages", style: "tanstack" as const }],
      rootDir: app.path,
    };
    await expect(generateRouteTypes(options)).rejects.toThrow("discovery regression");
    writeAppFile(app.path, "src/pages/index.tsx", page);
    await generateRouteTypes(options);
    const database = new Database(databasePath);
    try {
      expect(() => database.exec("BEGIN EXCLUSIVE")).not.toThrow();
    } finally {
      database.close();
    }
  } finally {
    app.cleanup();
  }
});

test("typegen accepts a page acquiring an exclusive database lock at module scope", async () => {
  const app = createTmpApp("cli-app-ssr");
  try {
    writeAppFile(
      app.path,
      "src/pages/index.tsx",
      `import { defineRoute } from "@teyik0/furin";
import { Database } from "bun:sqlite";
const database = new Database(${JSON.stringify(join(app.path, "page.db"))});
database.exec("CREATE TABLE IF NOT EXISTS messages (message TEXT); BEGIN EXCLUSIVE");
export const route = defineRoute("/").config({ mode: "ssr" })
  .loader(() => database.query("SELECT 'page lock' AS message").get())
  .page(({ message }) => <main>{message}</main>);`
    );
    await generateRouteTypes({ apps: [{ pagesDir: "src/pages", style: "tanstack" }], rootDir: app.path });
    expect(await Bun.file(join(app.path, "furin-env.d.ts")).text()).toContain('"/":');
  } finally {
    app.cleanup();
  }
});

function createNativeLeaseApp() {
  const app = createTmpApp("cli-app-ssr");
  writeAppFile(
    app.path,
    "src/lease.ts",
    `
import { dlopen, FFIType } from "bun:ffi";
import { Database } from "bun:sqlite";
import { openSync } from "node:fs";
const library = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});
const fd = openSync(${JSON.stringify(join(app.path, "instance.lock"))}, "a+");
if (library.symbols.flock(fd, 6) !== 0) throw new Error("The data directory is already in use by another instance");
export const database = new Database(${JSON.stringify(join(app.path, "exclusive.db"))});
database.exec("CREATE TABLE IF NOT EXISTS lease (value TEXT); BEGIN EXCLUSIVE");
`
  );
  writeAppFile(
    app.path,
    "src/server.ts",
    `
import { Elysia } from "elysia";
import { furin } from "@teyik0/furin";
import { database } from "./lease";
const app = new Elysia().get("/lease", () => database.query("SELECT 1").get())
  .use(await furin({ style: "tanstack", pagesDir: import.meta.dir + "/pages" }));
export default app;
`
  );
  writeAppFile(
    app.path,
    "src/pages/index.tsx",
    `
import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/").config({ mode: "ssg" })
  .staticParams(() => [{}])
  .loader(() => ({ message: "Native lease released" }))
  .page(({ message }) => <main>{message}</main>);
`
  );
  return app;
}

test.skipIf(process.platform === "win32")(
  "AOT releases native flock and SQLite locks before production prerender",
  async () => {
    const app = createNativeLeaseApp();
    try {
      await buildApp({ rootDir: app.path, target: "bun" });
      expect(
        await Bun.file(join(app.path, ".furin/build/bun/furin-prerender.json")).text()
      ).toContain("Native lease released");
    } finally {
      app.cleanup();
    }
  },
  30_000
);

test
  .skipIf(process.platform === "win32")
  .each(["evaluation", "registrations", "bundle", "exit"] as const)(
  "failed AOT %s releases native locks before rejecting",
  async (stage) => {
    const app = createNativeLeaseApp();
    try {
      const server = await Bun.file(join(app.path, "src/server.ts")).text();
      if (stage === "registrations") {
        writeAppFile(
          app.path,
          "src/server.ts",
          server.replace(
            'await furin({ style: "tanstack", pagesDir: import.meta.dir + "/pages" })',
            'process.env.ELYSIA_AOT_BUILD ? new Elysia() : await furin({ style: "tanstack", pagesDir: import.meta.dir + "/pages" })'
          )
        );
      } else if (stage !== "bundle") {
        writeAppFile(
          app.path,
          "src/server.ts",
          `${server}
if (process.env.ELYSIA_AOT_BUILD) {
  ${stage === "exit" ? "process.exit(37);" : 'throw new TypeError("native evaluation regression");'}
}
`
        );
      }
      const plugins: Bun.BunPlugin[] =
        stage === "bundle"
          ? [
              {
                name: "failed-native-bundle",
                setup(build) {
                  build.onLoad({ filter: /\/server\.ts$/ }, () => {
                    throw new Error("native bundling regression");
                  });
                },
              },
            ]
          : [];
      const build = buildApp({
        apps: [{ pagesDir: "src/pages", style: "tanstack" }],
        rootDir: app.path,
        target: "bun",
        plugins,
      });
      if (stage === "bundle") {
        await expect(build).rejects.toMatchObject({
          errors: expect.arrayContaining([
            expect.objectContaining({
              message: expect.stringContaining("native bundling regression"),
            }),
          ]),
        });
      } else if (stage === "evaluation") {
        await expect(build).rejects.toMatchObject({
          name: "TypeError",
          message: "native evaluation regression",
          stack: expect.stringContaining("src/server.ts"),
        });
      } else {
        await expect(build).rejects.toThrow(
          stage === "exit" ? "Elysia AOT process exited (37)" : 'built but not mounted: prefix "/"'
        );
      }
      const probe = await runProcess(
        [
          process.execPath,
          "-e",
          'await import("./src/lease.ts"); console.log("native lease available"); process.exit(0);',
        ],
        { cwd: app.path, timeoutMs: 5_000 }
      );
      expect(probe.exitCode, probe.stderr).toBe(0);
      expect(probe.stdout).toContain("native lease available");
    } finally {
      app.cleanup();
    }
  },
  30_000
);

function createApiPrerenderApp(mode: "isr" | "ssg") {
  const app = createTmpApp("cli-app-ssr");
  writeAppFile(
    app.path,
    "src/api.ts",
    `import Elysia from "elysia";
export const api = new Elysia().get("/api/message", () => ({ message: "In-memory API" }));`
  );
  writeAppFile(
    app.path,
    "src/pages/index.tsx",
    `import { defineRoute } from "@teyik0/furin";
import { treaty } from "@elysia/eden";
import { api } from "../api";

export const route = defineRoute("/")
  .config({ mode: ${JSON.stringify(mode)}, revalidate: 60 })
  .staticParams(() => [{}])
  .loader(async () => {
    const { data, error } = await treaty(api).api.message.get();
    if (error) throw error;
    return data;
  })
  .page(({ message }) => <main>{message}</main>);`
  );
  writeAppFile(
    app.path,
    "src/server.ts",
    `import { furin } from "@teyik0/furin";
import { api } from "./api";
export default api.use(await furin({ style: "tanstack", pagesDir: import.meta.dir + "/pages" }));`
  );
  return app;
}

test.each(["ssg", "isr"] as const)(
  "Vercel rejects a failed production %s prerender instead of caching its error page",
  async (mode) => {
    const app = createApiPrerenderApp(mode);
    try {
      writeAppFile(
        app.path,
        "src/api.ts",
        `import Elysia from "elysia";
export const api = new Elysia().get("/api/message", () => {
  throw new Error("prerender regression");
});`
      );
      const build = await runCli(["build", "--target", "vercel"], { cwd: app.path });
      expect(build.exitCode).toBe(1);
      expect(build.stderr).toContain("Production prerender failed");
      expect(build.stderr).toContain("HTTP 500");
      expect(
        await Bun.file(
          join(app.path, `.vercel/output/functions/index-${mode}.prerender-fallback.html`)
        ).exists()
      ).toBe(false);
    } finally {
      app.cleanup();
    }
  },
  30_000
);

test.each(["ssg", "isr"] as const)(
  "Vercel reports the loader error that failed a production %s prerender",
  async (mode) => {
    const app = createApiPrerenderApp(mode);
    try {
      writeAppFile(
        app.path,
        "src/pages/index.tsx",
        `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/")
  .config({ mode: ${JSON.stringify(mode)}, revalidate: 60 })
  .staticParams(() => [{}])
  .loader(() => {
    throw new Error("upstream API is redeploying");
  })
  .page(() => <main>never</main>);`
      );
      const build = await runCli(["build", "--target", "vercel"], { cwd: app.path });
      expect(build.exitCode).toBe(1);
      expect(build.stderr).toContain("Production prerender failed");
      expect(build.stderr).toContain("upstream API is redeploying");
    } finally {
      app.cleanup();
    }
  },
  30_000
);

test.each(["ssg", "isr"] as const)(
  "Vercel preserves a %s prerender's legitimate 404 response",
  async (mode) => {
    const app = createApiPrerenderApp(mode);
    try {
      writeAppFile(
        app.path,
        "src/server.ts",
        `import { furin } from "@teyik0/furin";
import { api } from "./api";
export default api
  .onBeforeHandle(({ path, status }) => {
    if (path === "/") return status(404, "not found");
  })
  .use(await furin({ style: "tanstack", pagesDir: import.meta.dir + "/pages" }));`
      );
      const build = await runCli(["build", "--target", "vercel"], { cwd: app.path });
      expect(build.exitCode, build.stderr).toBe(0);
      const config = await Bun.file(
        join(app.path, `.vercel/output/functions/index-${mode}.prerender-config.json`)
      ).json();
      expect(config.initialStatus).toBe(404);
    } finally {
      app.cleanup();
    }
  },
  30_000
);

test.each(["use", "onStart"] as const)(
  "Vercel builds an API extended with .%s() after an in-memory ISR loader request",
  async (method) => {
    const app = createApiPrerenderApp("isr");
    try {
      if (method === "onStart") {
        writeAppFile(
          app.path,
          "src/server.ts",
          `import { furin } from "@teyik0/furin";
import { api } from "./api";
export default api.onStart(() => {}).use(await furin({ style: "tanstack", pagesDir: import.meta.dir + "/pages" }));`
        );
      }

      const build = await runCli(["build", "--target", "vercel"], { cwd: app.path });
      expect(build.exitCode, build.stderr).toBe(0);
      const fallbackPath = join(
        app.path,
        ".vercel/output/functions/index-isr.prerender-fallback.html"
      );
      expect(await Bun.file(fallbackPath).text()).toContain("In-memory API");
      const handlerPath = join(app.path, ".vercel/output/functions/__server.func/index.js");
      const handler = (await import(handlerPath)).default;
      const apiResponse = await handler.fetch(new Request("http://localhost/api/message"));
      expect(apiResponse.status).toBe(200);
      expect(await apiResponse.json()).toEqual({ message: "In-memory API" });
      const pageResponse = await handler.fetch(new Request("http://localhost/"));
      expect(pageResponse.status).toBe(200);
      expect(await pageResponse.text()).toContain("In-memory API");
    } finally {
      app.cleanup();
    }
  },
  30_000
);

test.each(["", "/api"])(
  "Vercel's precompiled production Sync app preserves GET and POST mounts at %s",
  async (prefix) => {
    const app = createApiPrerenderApp("isr");
    try {
      writeAppFile(
        app.path,
        "src/server.ts",
        `import { furin } from "@teyik0/furin";
import { SqliteSyncAdapter, migrateSqliteSync } from "@teyik0/furin/sync/sqlite";
import { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { api } from "./api";
const database = new Database(import.meta.dir + "/sync.db");
migrateSqliteSync(database);
const sync = {
  adapter: new SqliteSyncAdapter({ database, namespace: "production-mount" }),
  principal: () => { throw new Error("Mounted handlers own authentication"); },
};
export default api
  .use(new Elysia({ prefix: ${JSON.stringify(prefix)} }).mount(async (request) =>
    Response.json({
      environment: process.env.NODE_ENV,
      method: request.method,
      path: new URL(request.url).pathname,
      body: await request.text(),
    }, { headers: { "set-cookie": "session=mounted; HttpOnly" } })
  ))
  .use(await furin({ style: "tanstack", pagesDir: import.meta.dir + "/pages", sync }))
  .compile();`
      );
      const build = await runCli(["build", "--target", "vercel"], { cwd: app.path });
      expect(build.exitCode, build.stderr).toBe(0);
      const handlerPath = join(app.path, ".vercel/output/functions/__server.func/index.js");
      const script = `
const handler = (await import(process.argv[1])).default;
await Promise.all(["GET", "POST"].map(async (method) => {
  const body = method === "POST" ? "sign-in" : "";
  const response = await handler.fetch(new Request(${JSON.stringify(`http://localhost${prefix}/auth/get-session`)}, {
    method, body: body || undefined,
  }));
  if (response.status !== 200) throw new Error("Mounted " + method + " returned HTTP " + response.status);
  if (response.headers.get("set-cookie") !== "session=mounted; HttpOnly") throw new Error("Mount cookie lost");
  const expected = { environment: "production", method, path: "/auth/get-session", body };
  const actual = await response.json();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Mount forwarding mismatch: " + JSON.stringify(actual));
}));
process.exit(0);`;
      // Exit the production worker before cleanup so its SQLite handle cannot lock files on Windows.
      const child = Bun.spawn([process.execPath, "-e", script, handlerPath], {
        cwd: app.path,
        env: { ...process.env, NODE_ENV: "production" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exitCode, `${stderr}\n${stdout}`).toBe(0);
    } finally {
      app.cleanup();
    }
  },
  30_000
);

test("Bun builds and serves an API extended after an in-memory SSG loader request", async () => {
  const app = createApiPrerenderApp("ssg");
  try {
    const build = await runCli(["build", "--target", "bun"], { cwd: app.path });
    expect(build.exitCode, build.stderr).toBe(0);
    const port = await getFreePort();
    const server = startProcess([process.execPath, ".furin/build/bun/server.js"], {
      cwd: app.path,
      env: { PORT: String(port) },
    });
    try {
      const pageResponse = await waitForHttp(`http://localhost:${port}/`, { timeoutMs: 10_000 });
      expect(pageResponse.status).toBe(200);
      expect(await pageResponse.text()).toContain("In-memory API");
      const apiResponse = await fetch(`http://localhost:${port}/api/message`);
      expect(apiResponse.status).toBe(200);
      expect(await apiResponse.json()).toEqual({ message: "In-memory API" });
    } finally {
      server.kill("SIGKILL");
      await server.exitCode;
    }
  } finally {
    app.cleanup();
  }
}, 30_000);

test("Vercel still rejects an API sealed inside the server entry itself", async () => {
  const app = createApiPrerenderApp("isr");
  try {
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import { api } from "./api";
await api.handle(new Request("http://localhost/api/message"));
export default api.onStart(() => {}).use(await furin({ style: "tanstack", pagesDir: import.meta.dir + "/pages" }));`
    );
    const build = await runCli(["build", "--target", "vercel"], { cwd: app.path });
    expect(build.exitCode).toBe(1);
    expect(build.stderr).toContain("[Elysia] .onStart() called after the app was sealed");
  } finally {
    app.cleanup();
  }
}, 30_000);

test("Vercel prerenders include the mounted app's browser events and custom sync path", async () => {
  const app = createApiPrerenderApp("isr");
  try {
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import { SqliteSyncAdapter, migrateSqliteSync } from "@teyik0/furin/sync/sqlite";
import { Database } from "bun:sqlite";
import { api } from "./api";
const database = new Database(import.meta.dir + "/sync.db");
migrateSqliteSync(database);
const sync = {
  adapter: new SqliteSyncAdapter({ database, namespace: "prerender" }),
  path: "/changes",
  principal: () => "test",
};
export default api.use(await furin({ style: "tanstack", pagesDir: "./src/pages", prefix: "/tasks", sync }));`
    );
    keyPagesForPrefix(app.path, "src/pages", "/tasks");
    const build = await runCli(["build", "--target", "vercel"], { cwd: app.path });
    expect(build.exitCode, build.stderr).toBe(0);
    const fallback = await Bun.file(
      join(app.path, ".vercel/output/functions/tasks-isr.prerender-fallback.html")
    ).text();
    expect(fallback).toContain('src="/tasks/_furin/events/client.js"');
    expect(fallback).toContain(
      '<script id="__FURIN_SYNC__" type="application/json">{"path":"/changes"}</script>'
    );
    expect(fallback).toContain("In-memory API");
  } finally {
    app.cleanup();
  }
}, 30_000);
