import { expect, onTestFinished, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { createTmpApp, writeAppFile } from "../support/app-fixtures.ts";
import { getFreePort } from "../support/hmr.ts";
import { waitForHttp } from "../support/http.ts";
import { runCli, startProcess } from "../support/process.ts";

const BINARY = process.platform === "win32" ? "server.exe" : "server";
const COMPILED_FRAME = /([\w.-]+\.js):(\d+):(\d+)/;

const SERVER = `import { furin, furinInvalidate } from "@teyik0/furin";
import type { SyncAdapter } from "@teyik0/furin/sync";
import { Elysia, t } from "elysia";

const adapter: SyncAdapter = {
  scope: "host-local",
  abortMutation: async () => {},
  beginMutation: async () => ({ kind: "conflict", reason: "in-progress" }),
  completeMutation: async () => ({ kind: "lost" }),
  currentCursor: async () => "0",
  readChanges: async () => ({ changes: [], cursor: "0", hasMore: false, reset: false }),
  renewMutation: async () => "lost",
};

const api = new Elysia({ name: "notes-api", prefix: "/api" })
  .use(furinInvalidate())
  .get("/boom", () => {
    console.log(new Error("boom").stack);
    return "logged";
  })
  .post("/notes", { body: t.Object({ title: t.String() }) }, ({ body, invalidate }) => {
    invalidate({ tags: ["notes"] });
    return { title: body.title };
  });

export default new Elysia()
  .use(api)
  .use(await furin({ pagesDir: \`\${import.meta.dir}/pages\`, style: "tanstack", sync: { adapter, principal: () => "test" } }));
`;

const PAGES = {
  "src/counter.tsx": `"use client";
import { useState } from "react";
export default function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>Count: {count}</button>;
}`,
  "src/pages/index.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/")
  .config({ mode: "ssr" })
  .loader(() => ({ greeting: "Rendered on request" }))
  .page(({ greeting }) => <main>{greeting}</main>);`,
  "src/pages/deferred.tsx": `import { Await, defer, defineRoute } from "@teyik0/furin";
import { Suspense } from "react";
export const route = defineRoute("/deferred")
  .config({ mode: "ssr" })
  .loader(() => defer({ slow: Bun.sleep(20).then(() => "Streamed later") }))
  .page(({ slow }) => (
    <Suspense fallback={<p>Waiting</p>}>
      <Await resolve={slow}>{(value) => <p>{value}</p>}</Await>
    </Suspense>
  ));`,
  "src/pages/moved.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/moved")
  .config({ mode: "ssr" })
  .loader(({ redirect }) => {
    throw redirect("/", 302);
  })
  .page(() => null);`,
  "src/pages/rsc.tsx": `import { defineRoute } from "@teyik0/furin";
import { CompositeComponent, createCompositeComponent } from "@teyik0/furin/rsc";
import Counter from "../counter.tsx";
export const route = defineRoute("/rsc")
  .config({ mode: "ssr" })
  .loader(async () => ({
    card: await createCompositeComponent(({ children }) => <section><Counter />{children}</section>),
  }))
  .page(({ card }) => <CompositeComponent src={card}><span>Client slot</span></CompositeComponent>);`,
};

function openSocket(url: string): Promise<void> {
  const socket = new WebSocket(url);
  return new Promise((resolve, reject) => {
    socket.addEventListener("open", () => {
      socket.close();
      resolve();
    });
    socket.addEventListener("error", () => reject(new Error(`${url} did not open`)));
  });
}

// The "server" build also asks for source maps: Bun's external maps drop function sources
// from an AOT executable, so routes no longer match their Elysia AOT build. Elysia compiles
// them again at runtime, or answers 500 where it cannot.
test.each([
  { mode: "server", serverSourceMaps: true, signal: "SIGTERM" },
  { mode: "embed", serverSourceMaps: false, signal: "SIGINT" },
] as const)(
  "an AOT executable ($mode) serves the whole application away from its sources",
  async ({ mode, serverSourceMaps, signal }) => {
    const app = createTmpApp("cli-app");
    const deployed = mkdtempSync(join(tmpdir(), "furin-aot-"));
    onTestFinished(() =>
      rmSync(deployed, { force: true, maxRetries: 50, recursive: true, retryDelay: 100 })
    );
    const maps = new Map<string, string>();
    try {
      for (const [path, source] of Object.entries(PAGES)) {
        writeAppFile(app.path, path, source);
      }
      writeAppFile(app.path, "src/server.ts", SERVER);
      writeAppFile(app.path, "public/robots.txt", "public asset");
      writeAppFile(
        app.path,
        "furin.config.ts",
        `export default ${JSON.stringify({
          bun: { compile: { aot: true, mode, trim: true } },
          serverSourceMaps,
        })};\n`
      );
      const result = await runCli(["build"], { cwd: app.path });
      expect(result.exitCode, result.stderr + result.stdout).toBe(0);

      const target = join(app.path, ".furin/build/bun");
      // The bundle, its Flight codec and any map are in the executable or in the private directory.
      expect(readdirSync(target).filter((name) => /\.(?:js|json|map)$/.test(name))).toEqual([]);
      expect(existsSync(join(target, "client"))).toBe(mode === "server");
      const mapDir = join(app.path, ".furin/build/private/server-sourcemaps/bun");
      for (const name of existsSync(mapDir) ? readdirSync(mapDir) : []) {
        maps.set(name, readFileSync(join(mapDir, name), "utf8"));
      }
      cpSync(target, deployed, { recursive: true });
    } finally {
      // Nothing the executable needs may stay in the project.
      app.cleanup();
    }

    const port = await getFreePort();
    const origin = `http://127.0.0.1:${port}`;
    const server = startProcess([join(deployed, BINARY)], {
      cwd: tmpdir(),
      env: { PORT: String(port) },
    });
    try {
      const home = await waitForHttp(`${origin}/`, { timeoutMs: 30_000 }).catch((error) => {
        throw new Error(`${error}\n${server.getStdout()}\n${server.getStderr()}`);
      });
      const html = await home.text();
      expect(html).toContain("Rendered on request");

      const script = html.match(/src="(\/_client\/[^"]+\.js)"/)?.[1];
      const asset = await fetch(`${origin}${script}`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(await (await fetch(`${origin}/public/robots.txt`)).text()).toBe("public asset");

      expect(await (await fetch(`${origin}/deferred`)).text()).toContain("Streamed later");
      const rsc = await fetch(`${origin}/rsc`);
      expect(rsc.status, server.getStderr()).toBe(200);
      expect(await rsc.text()).toContain("Client slot");

      const moved = await fetch(`${origin}/moved`, { redirect: "manual" });
      expect([moved.status, moved.headers.get("location")]).toEqual([302, "/"]);
      expect((await fetch(`${origin}/missing`)).status).toBe(404);

      const created = await fetch(`${origin}/api/notes`, {
        body: JSON.stringify({ title: "Hello" }),
        headers: { "content-type": "application/json", origin },
        method: "POST",
      });
      expect(created.status, server.getStderr()).toBe(200);
      expect(await created.json()).toEqual({ title: "Hello" });
      const invalid = await fetch(`${origin}/api/notes`, {
        body: JSON.stringify({ title: 1 }),
        headers: { "content-type": "application/json", origin },
        method: "POST",
      });
      expect(invalid.status).toBe(422);

      await openSocket(`ws://127.0.0.1:${port}/_furin/events`);

      const boom = await fetch(`${origin}/api/boom`);
      expect(boom.status, server.getStderr()).toBe(200);
      // No route may have drifted from the shape Elysia compiled at build time.
      expect(server.getStdout() + server.getStderr()).not.toContain("[elysia-aot]");

      if (serverSourceMaps) {
        const [, file, line, column] = server.getStdout().match(COMPILED_FRAME) ?? [];
        const original = originalPositionFor(new TraceMap(maps.get(`${file}.map`) as string), {
          column: Number(column) - 1,
          line: Number(line),
        });
        expect(original.source, server.getStdout()).toEndWith("src/server.ts");
      }
    } finally {
      server.kill(process.platform === "win32" ? "SIGKILL" : signal);
      const exitCode = await server.exitCode;
      if (process.platform !== "win32") {
        expect(exitCode, server.getStderr()).toBe(0);
      }
    }
  },
  90_000
);
