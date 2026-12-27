import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { startProductionServer } from "../../src/server/production-server.ts";
import { createTmpApp, type TmpApp, writeAppFile } from "../support/app-fixtures.ts";
import { getFreePort } from "../support/hmr.ts";
import { type RunningCli, runCli, startProcess } from "../support/process.ts";
import { waitFor } from "../support/wait.ts";

const RUNNING_RE = /\[furin\] Server running at (\S+)/;
// The pre-stop window lasts 5 seconds: this request outlives it.
const SLOW_MS = 6000;

// macOS scans a freshly compiled executable before its first launch: seconds, more under load.
const START_TIMEOUT_MS = 30_000;

async function runningAddress(server: RunningCli): Promise<string | undefined> {
  await waitFor(() => RUNNING_RE.test(server.getStdout()), "server did not start", START_TIMEOUT_MS);
  return server.getStdout().match(RUNNING_RE)?.[1];
}

// Windows has neither SIGTERM nor Unix socket paths in its temp directory.
describe.skipIf(process.platform === "win32")("Bun production entry listener", () => {
  let app: TmpApp;
  let socketDir: string;
  let socket: string;
  const servers: RunningCli[] = [];

  const start = (command: string[], env: Record<string, string | undefined>): RunningCli => {
    const server = startProcess(command, { cwd: app.path, env });
    servers.push(server);
    return server;
  };
  const bundle = (): string[] => [process.execPath, join(app.path, ".furin/build/bun/server.js")];

  beforeAll(async () => {
    app = createTmpApp("cli-app");
    // Unix socket paths are limited to about 100 bytes: keep it out of the worktree.
    socketDir = mkdtempSync(join(tmpdir(), "furin-"));
    socket = join(socketDir, "app.sock");
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin } from "@teyik0/furin";
import Elysia from "elysia";

export default new Elysia({ serve: { hostname: "127.0.0.1", port: 3111 } })
  .get("/api/slow", async () => {
    console.log("SLOW_ENTERED");
    await Bun.sleep(${SLOW_MS});
    return "finished";
  })
  .use(await furin({ pagesDir: import.meta.dir + "/pages", style: "tanstack" }));
`
    );
    const built = await runCli(["build", "--target", "bun"], { cwd: app.path });
    expect(built.exitCode, built.stderr + built.stdout).toBe(0);
  }, 30_000);

  afterAll(async () => {
    for (const server of servers) {
      server.kill("SIGKILL");
    }
    await Promise.all(servers.map((server) => server.exitCode));
    app.cleanup();
    rmSync(socketDir, { force: true, recursive: true });
  });

  test("SOCKET_PATH serves the app on a Unix socket and drains it on SIGTERM", async () => {
    const server = start(bundle(), { PORT: "3111", SOCKET_PATH: socket });
    expect(await runningAddress(server)).toBe(`unix:${socket}`);

    const page = await fetch("http://localhost/", { unix: socket });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Home");
    const ready = await fetch("http://localhost/_furin/health/ready", { unix: socket });
    expect(await ready.json()).toEqual({ status: "ready" });

    const slow = fetch("http://localhost/api/slow", { unix: socket });
    await waitFor(
      () => server.getStdout().includes("SLOW_ENTERED"),
      "slow request did not start",
      5000
    );
    server.kill("SIGTERM");
    await Bun.sleep(200);
    const draining = await fetch("http://localhost/_furin/health/ready", { unix: socket });
    expect(draining.status).toBe(503);
    expect(await (await slow).text()).toBe("finished");
    expect(await server.exitCode).toBe(0);
    expect(existsSync(socket)).toBe(false);
  }, 20_000);

  test("without SOCKET_PATH the server listens on PORT, on the app's hostname", async () => {
    const port = await getFreePort();
    const server = start(bundle(), { PORT: `${port}`, SOCKET_PATH: undefined });
    expect(await runningAddress(server)).toBe(`http://localhost:${port}`);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    server.kill("SIGKILL");
    await server.exitCode;
  });

  test("a socket held by a running server is neither removed nor taken over", async () => {
    const owner = start(bundle(), { SOCKET_PATH: socket });
    await runningAddress(owner);
    const second = start(bundle(), { SOCKET_PATH: socket });
    expect(await second.exitCode).not.toBe(0);
    expect(second.getStderr()).toContain("EADDRINUSE");
    const live = await fetch("http://localhost/_furin/health/live", { unix: socket });
    expect(live.status).toBe(200);
    owner.kill("SIGINT");
    expect(await owner.exitCode).toBe(0);
  });

  test("a compiled executable honors SOCKET_PATH", async () => {
    const built = await runCli(["build", "--target", "bun", "--compile", "embed"], {
      cwd: app.path,
    });
    expect(built.exitCode, built.stderr + built.stdout).toBe(0);
    const server = start([join(app.path, ".furin/build/bun/server")], { SOCKET_PATH: socket });
    expect(await runningAddress(server)).toBe(`unix:${socket}`);
    expect(await (await fetch("http://localhost/", { unix: socket })).text()).toContain("Home");
    server.kill("SIGINT");
    expect(await server.exitCode).toBe(0);
  }, 60_000);

  test("idleTimeout applies to a Unix socket", async () => {
    const lifecycle = startProductionServer({
      app: new Elysia().get("/", () => Bun.sleep(8000)),
      idleTimeout: 1,
      preStopDelayMs: 0,
      unix: socket,
    });
    try {
      await expect(fetch("http://localhost/", { unix: socket })).rejects.toThrow();
    } finally {
      await lifecycle.server.stop(true);
      await lifecycle.shutdown();
    }
  });
});
