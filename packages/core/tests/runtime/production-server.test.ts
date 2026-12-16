import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type NetConnectOpts } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Elysia } from "elysia";
import { createBrowserEventsPlugin } from "../../src/server/browser-events/plugin.ts";
import {
  closeBrowserEventConnections,
  registerBrowserEventConnection,
  unregisterBrowserEventConnection,
} from "../../src/server/browser-events/shutdown.ts";
import { createFurinEvlog } from "../../src/server/evlog.ts";
import { startProductionServer } from "../../src/server/production-server.ts";
import type { SyncAdapter } from "../../src/server/sync/adapter.ts";
import { migrateSqliteSync, sqliteSyncAdapter } from "../../src/server/sync/sqlite/index.ts";
import { subscribeSyncCursor } from "../../src/server/sync/stream.ts";

const CONNECTION_CLOSE_RE = /^connection: close\r$/im;

test.each([
  { name: "SIGINT", signals: 'process.emit("SIGINT");' },
  { name: "SIGINT during a SIGTERM", signals: 'process.emit("SIGTERM"); process.emit("SIGINT");' },
])("$name skips the pre-stop delay that SIGTERM keeps for load balancers", async ({ signals }) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { Elysia } from "elysia";
    import { startProductionServer } from "./src/server/production-server.ts";
    startProductionServer({ app: new Elysia(), port: 0, preStopDelayMs: 5000 });
    ${signals}
  `,
    ],
    { cwd: fileURLToPath(new URL("../../", import.meta.url)), stderr: "pipe", stdout: "pipe" }
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      child.exited,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 4000);
      }),
    ]);
    expect(result).toBe(0);
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
  }
});

test("connections registered during a server drain are closed and awaited", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  let firstClosed = false;
  let lateClosed = false;
  const first = () => {
    firstClosed = true;
  };
  const late = () => {
    lateClosed = true;
  };
  registerBrowserEventConnection(server, first);
  const closing = closeBrowserEventConnections(server);
  try {
    expect(firstClosed).toBe(true);
    registerBrowserEventConnection(server, late);
    expect(lateClosed).toBe(true);
    unregisterBrowserEventConnection(server, first);
    let finished = false;
    closing.then(() => {
      finished = true;
    });
    await Bun.sleep(0);
    expect(finished).toBe(false);
    unregisterBrowserEventConnection(server, late);
    await closing;
  } finally {
    unregisterBrowserEventConnection(server, first);
    unregisterBrowserEventConnection(server, late);
    await closing;
    await server.stop(true);
  }
});

test.each([
  { code: 7, mode: "success" },
  { code: 1, mode: "failure" },
  { code: 7, mode: "deadline" },
])("signal shutdown exits with lingering handles: $mode", async ({ mode, code }) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { Elysia } from "elysia";
    import { startProductionServer } from "./src/server/production-server.ts";
    setInterval(() => {}, 1000);
    process.exitCode = 7;
    startProductionServer({
      app: new Elysia().get("/", () => "ok"), port: 0,
      preStopDelayMs: 0, shutdownTimeoutMs: 100,
      onShutdown: async () => {
        if (${JSON.stringify(mode)} === "failure") throw new Error("cleanup failed");
        if (${JSON.stringify(mode)} === "deadline") await new Promise(() => {});
      },
    });
    startProductionServer({
      app: new Elysia(), port: 0,
      preStopDelayMs: 0, shutdownTimeoutMs: 1000,
      onShutdown: async () => {
        await Bun.sleep(200);
        console.log("SECOND_SERVER_DRAINED");
      },
    });
    process.emit("SIGTERM");
  `,
    ],
    { cwd: fileURLToPath(new URL("../../", import.meta.url)), stderr: "pipe", stdout: "pipe" }
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      child.exited,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 3000);
      }),
    ]);
    expect(result).toBe(code);
    expect(await new Response(child.stdout).text()).toContain("SECOND_SERVER_DRAINED");
    if (mode === "failure") {
      expect(await new Response(child.stderr).text()).toContain("Graceful shutdown failed");
    }
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
  }
});

describe("Bun production lifecycle", () => {
  test("runs Elysia cleanup and releases the server before completing shutdown", async () => {
    let cleanups = 0;
    const app = new Elysia()
      .get("/", () => "ok")
      .onStop(() => {
        cleanups += 1;
      });
    const lifecycle = startProductionServer({
      app,
      port: 0,
      preStopDelayMs: 0,
      shutdownTimeoutMs: 1000,
    });
    try {
      expect(await (await fetch(`http://localhost:${lifecycle.server.port}/`)).text()).toBe("ok");
      await lifecycle.shutdown();
      expect(cleanups).toBe(1);
      expect(app.server).toBeUndefined();
      await lifecycle.shutdown();
      expect(cleanups).toBe(1);
    } finally {
      await app.stop(true);
    }
  });

  test("separates liveness and readiness while draining in-flight requests", async () => {
    const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>();
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const app = new Elysia()
      .get("/slow", async () => {
        markEntered();
        await release;
        return "finished";
      })
      .get("/_furin/health/admin", () => "private")
      .get("/", () => "ok");
    const lifecycle = startProductionServer({
      app,
      port: 0,
      preStopDelayMs: 1000,
      shutdownTimeoutMs: 2000,
    });
    const origin = `http://localhost:${lifecycle.server.port}`;

    try {
      expect((await fetch(`${origin}/_furin/health/live`)).status).toBe(200);
      expect((await fetch(`${origin}/_furin/health/ready`)).status).toBe(200);
      const slow = fetch(`${origin}/slow`);
      await entered;
      const shutdown = lifecycle.shutdown();
      expect((await fetch(`${origin}/_furin/health/ready`)).status).toBe(503);
      expect((await fetch(`${origin}/_furin/health/live`)).status).toBe(200);
      expect(await (await fetch(`${origin}/`)).text()).toBe("ok");
      expect((await fetch(`${origin}/_furin/health/admin`)).status).toBe(200);
      resolve();
      expect(await (await slow).text()).toBe("finished");
      await shutdown;
    } finally {
      resolve();
      await lifecycle.shutdown();
    }
  });

  test("starts the connection-drain timeout after the pre-stop delay", async () => {
    const { promise: entered, resolve: markEntered } = Promise.withResolvers<void>();
    const { promise: release, resolve } = Promise.withResolvers<void>();
    const app = new Elysia().get("/slow", async () => {
      markEntered();
      await release;
      return "finished";
    });
    const lifecycle = startProductionServer({
      app,
      port: 0,
      preStopDelayMs: 1000,
      shutdownTimeoutMs: 500,
    });

    try {
      const slow = fetch(`http://localhost:${lifecycle.server.port}/slow`);
      await entered;
      const shutdown = lifecycle.shutdown();
      await Bun.sleep(1050);
      resolve();
      expect(await (await slow).text()).toBe("finished");
      await shutdown;
    } finally {
      resolve();
      await lifecycle.shutdown();
    }
  });
});

/** A proxy's worker: it sends requests one after another, on one connection while it lasts. */
async function keepAliveWorker(
  target: () => NetConnectOpts,
  finished: () => boolean
): Promise<{ failures: string[]; requests: number }> {
  const failures: string[] = [];
  let requests = 0;
  while (!finished()) {
    const socket = connect(target());
    // biome-ignore lint/performance/noAwaitInLoops: a new connection opens only once the previous one closed.
    await new Promise<void>((resolve) => {
      let received = "";
      let closing = false;
      const send = () => {
        received = "";
        requests += 1;
        socket.write("GET / HTTP/1.1\r\nhost: localhost\r\n\r\n");
      };
      socket.on("connect", send);
      socket.on("error", () => undefined);
      socket.on("data", (chunk) => {
        received += chunk;
        if (!received.endsWith("\r\n\r\nok")) {
          if (received.startsWith("HTTP/1.1 503")) {
            failures.push("503");
            socket.destroy();
          }
          return;
        }
        closing = CONNECTION_CLOSE_RE.test(received) || finished();
        if (closing) {
          socket.end();
        } else {
          setTimeout(send, 1);
        }
      });
      socket.on("close", () => {
        if (!closing && failures.at(-1) !== "503") {
          failures.push("connection cut");
        }
        resolve();
      });
    });
  }
  return { failures, requests };
}

test.each(process.platform === "win32" ? ["TCP"] : ["TCP", "Unix socket"])(
  "a proxy reusing its connections loses no request while the server drains: %s",
  async (transport) => {
    const directory = mkdtempSync(join(tmpdir(), "furin-"));
    const start = (name: string) => {
      const path = join(directory, name);
      const lifecycle = startProductionServer({
        app: new Elysia().get("/", () => "ok"),
        preStopDelayMs: 1000,
        shutdownTimeoutMs: 2000,
        ...(transport === "TCP" ? { port: 0 } : { unix: path }),
      });
      const address: NetConnectOpts =
        transport === "TCP"
          ? { host: "localhost", port: lifecycle.server.port as number }
          : { path };
      return { address, lifecycle };
    };
    const current = start("current.sock");
    const next = start("next.sock");
    let target = current.address;
    let finished = false;
    try {
      const workers = Array.from({ length: 20 }, () =>
        keepAliveWorker(
          () => target,
          () => finished
        )
      );
      await Bun.sleep(100);
      target = next.address;
      await current.lifecycle.shutdown();
      await Bun.sleep(50);
      finished = true;
      const results = await Promise.all(workers);
      expect(results.flatMap(({ failures }) => failures)).toEqual([]);
      expect(results.every(({ requests }) => requests > 10)).toBe(true);
    } finally {
      finished = true;
      await Promise.all([current.lifecycle.shutdown(), next.lifecycle.shutdown()]);
      rmSync(directory, { force: true, recursive: true });
    }
  }
);

test("a stream and a WebSocket opened while the server drains keep working until it stops", async () => {
  const lifecycle = startProductionServer({
    app: new Elysia().use(createBrowserEventsPlugin({ development: true })).get(
      "/stream",
      () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              for (const event of ["one", "two", "three"]) {
                controller.enqueue(new TextEncoder().encode(`data: ${event}\n\n`));
                // biome-ignore lint/performance/noAwaitInLoops: the events are spread over the drain.
                await Bun.sleep(800);
              }
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } }
        )
    ),
    port: 0,
    // Long enough for a loaded machine to open both before the server rejects.
    preStopDelayMs: 2000,
    shutdownTimeoutMs: 2000,
  });
  const shutdown = lifecycle.shutdown();
  const origin = `localhost:${lifecycle.server.port}`;
  const stream = fetch(`http://${origin}/stream`);
  const socket = new WebSocket(`ws://${origin}/_furin/events`);
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  socket.addEventListener("open", () => opened.resolve());
  socket.addEventListener("error", () => opened.reject(new Error("The WebSocket did not open")));
  socket.addEventListener("close", () => closed.resolve());
  try {
    await opened.promise;
    const response = await stream;
    expect(response.headers.get("connection")).toBe("close");
    expect(await response.text()).toBe("data: one\n\ndata: two\n\ndata: three\n\n");
    await closed.promise;
  } finally {
    await shutdown;
  }
});

test("bounds application cleanup by the shutdown timeout", async () => {
  const { promise: cleanupStarted, resolve: markCleanupStarted } = Promise.withResolvers<void>();
  const { promise: releaseCleanup, resolve } = Promise.withResolvers<void>();
  const lifecycle = startProductionServer({
    app: new Elysia().get("/", () => "ok"),
    onShutdown: () => {
      markCleanupStarted();
      return releaseCleanup;
    },
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 1000,
  });

  try {
    let completed = false;
    const shutdown = lifecycle.shutdown().then(() => {
      completed = true;
      return "stopped";
    });
    await Promise.race([
      cleanupStarted,
      Bun.sleep(1500).then(() => {
        throw new Error("Application cleanup did not start");
      }),
    ]);
    expect(completed).toBe(false);
    const result = await Promise.race([shutdown, Bun.sleep(1400).then(() => "timed-out")]);
    expect(result).toBe("stopped");
  } finally {
    resolve();
    await lifecycle.shutdown();
  }
});

test("a second server does not steal the first server's pending log drains", async () => {
  const { promise: releaseDrain, resolve } = Promise.withResolvers<void>();
  const { promise: drainStarted, resolve: markDrainStarted } = Promise.withResolvers<void>();
  const first = startProductionServer({
    app: new Elysia()
      .use(
        createFurinEvlog({
          drain: async () => {
            markDrainStarted();
            await releaseDrain;
          },
        })
      )
      .get("/", () => "ok"),
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });
  const second = startProductionServer({
    app: new Elysia().get("/", () => "ok"),
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });

  try {
    await fetch(`http://localhost:${first.server.port}/`);
    await drainStarted;
    let completed = false;
    const shutdown = first.shutdown().then(() => {
      completed = true;
    });
    await Bun.sleep(20);
    expect(completed).toBe(false);
    resolve();
    await shutdown;
  } finally {
    resolve();
    await Promise.all([first.shutdown(), second.shutdown()]);
  }
});

test("serves no request before the application's async plugins resolve", async () => {
  const guard = Bun.sleep(50).then(() =>
    new Elysia({ name: "guard" }).onRequest(({ status }) => status(401, "denied"))
  );
  const lifecycle = startProductionServer({
    app: new Elysia().use(guard).get("/", () => "ok"),
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });

  try {
    const response = await fetch(`http://localhost:${lifecycle.server.port}/`);
    expect(response.status).toBe(401);
  } finally {
    await lifecycle.shutdown();
  }
});

test("an idle server's shutdown does not wait for another server's pending log drains", async () => {
  const { promise: releaseDrain, resolve } = Promise.withResolvers<void>();
  const { promise: drainStarted, resolve: markDrainStarted } = Promise.withResolvers<void>();
  const busy = startProductionServer({
    app: new Elysia()
      .use(
        createFurinEvlog({
          drain: async () => {
            markDrainStarted();
            await releaseDrain;
          },
        })
      )
      .get("/", () => "ok"),
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });
  const idle = startProductionServer({
    app: new Elysia().get("/", () => "ok"),
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });

  try {
    await fetch(`http://localhost:${busy.server.port}/`);
    await drainStarted;
    const outcome = await Promise.race([
      idle.shutdown().then(() => "stopped"),
      Bun.sleep(500).then(() => "waiting"),
    ]);
    expect(outcome).toBe("stopped");
  } finally {
    resolve();
    await Promise.all([busy.shutdown(), idle.shutdown()]);
  }
});

test("waits for deferred log drains before application resource cleanup", async () => {
  const { promise: releaseDrain, resolve: resolveDrain } = Promise.withResolvers<void>();
  const { promise: drainStarted, resolve: markDrainStarted } = Promise.withResolvers<void>();
  const order: string[] = [];
  const app = new Elysia()
    .use(
      createFurinEvlog({
        drain: async () => {
          markDrainStarted();
          await releaseDrain;
          order.push("drain");
        },
      })
    )
    .get("/", () => "ok")
    .onStop(() => {
      order.push("cleanup");
    });
  const lifecycle = startProductionServer({
    app,
    onShutdown: () => {
      order.push("shutdown");
    },
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });

  try {
    await fetch(`http://localhost:${lifecycle.server.port}/`);
    await drainStarted;
    let completed = false;
    const shutdown = lifecycle.shutdown().then(() => {
      completed = true;
    });
    await Bun.sleep(10);
    expect(completed).toBe(false);
    resolveDrain();
    await shutdown;
    expect(order).toEqual(["drain", "cleanup", "shutdown"]);
  } finally {
    resolveDrain();
    await lifecycle.shutdown();
  }
});

test("closes Furin browser-event WebSockets before stopping Bun", async () => {
  const app = new Elysia().use(createBrowserEventsPlugin({ development: true }));
  const lifecycle = startProductionServer({
    app,
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });
  const socket = new WebSocket(`ws://localhost:${lifecycle.server.port}/_furin/events`);
  const { promise: opened, resolve: markOpened } = Promise.withResolvers<void>();
  const { promise: closed, resolve: markClosed } = Promise.withResolvers<number>();
  socket.addEventListener("open", () => markOpened());
  socket.addEventListener("close", (event) => markClosed(event.code));

  try {
    await opened;
    await lifecycle.shutdown();
    expect(await closed).toBe(1001);
  } finally {
    socket.close();
    await lifecycle.shutdown();
  }
});

test("the configured shutdown deadline bounds an unacknowledged browser-event close", async () => {
  const { promise: stopped, resolve: markStopped } = Promise.withResolvers<void>();
  const app = new Elysia().onStop(() => markStopped());
  let lateCleanup = false;
  const lifecycle = startProductionServer({
    app,
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 50,
    onShutdown: () => {
      lateCleanup = true;
    },
  });
  let closeRequested = false;
  const close = () => {
    closeRequested = true;
  };
  registerBrowserEventConnection(lifecycle.server, close);
  try {
    await lifecycle.shutdown();
    await stopped;
    expect(closeRequested).toBe(true);
    expect(lifecycle.server.pendingRequests).toBe(0);
    expect(
      await app
        .handle(new Request("http://localhost/_furin/health/ready"))
        .then((response) => response.status)
    ).toBe(503);
  } finally {
    unregisterBrowserEventConnection(lifecycle.server, close);
    await lifecycle.shutdown();
  }
  await Bun.sleep(0);
  expect(lateCleanup).toBe(false);
});

test("shutting down one server leaves another server's browser-event sockets open", async () => {
  const first = startProductionServer({
    app: new Elysia().use(createBrowserEventsPlugin({ development: true })),
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });
  const second = startProductionServer({
    app: new Elysia().use(createBrowserEventsPlugin({ development: true })),
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: () => Promise.reject(new Error("not used")),
    completeMutation: () => Promise.reject(new Error("not used")),
    currentCursor: () => Promise.resolve("7"),
    readChanges: () => Promise.reject(new Error("not used")),
    renewMutation: () => Promise.reject(new Error("not used")),
    scope: "host-local",
  };
  let publish: (cursor: string) => void = () => undefined;
  const cursors: string[] = [];
  let unsubscribed = false;
  const subscription = await subscribeSyncCursor(
    {
      adapter,
      notifier: {
        publish: () => Promise.resolve(),
        subscribe: (listener) => {
          publish = listener;
          return Promise.resolve({
            unsubscribe: () => {
              unsubscribed = true;
              return Promise.resolve();
            },
          });
        },
      },
      principal: () => "test",
    },
    true,
    (cursor) => cursors.push(cursor)
  );
  const firstSocket = new WebSocket(`ws://localhost:${first.server.port}/_furin/events`);
  const secondSocket = new WebSocket(`ws://localhost:${second.server.port}/_furin/events`);
  const firstClosed = new Promise<void>((resolve) =>
    firstSocket.addEventListener("close", () => resolve(), { once: true })
  );

  try {
    await Promise.all(
      [firstSocket, secondSocket].map(
        (socket) =>
          new Promise<void>((resolve) =>
            socket.addEventListener("open", () => resolve(), { once: true })
          )
      )
    );
    await first.shutdown();
    await firstClosed;
    expect(firstSocket.readyState).toBe(WebSocket.CLOSED);
    expect(secondSocket.readyState).toBe(WebSocket.OPEN);
    publish("8");
    // Cursor broadcasts are coalesced on a trailing 100 ms window.
    await Bun.sleep(150);
    expect(unsubscribed).toBe(false);
    expect(cursors).toEqual(["7", "8"]);
  } finally {
    subscription.unsubscribe();
    firstSocket.close();
    secondSocket.close();
    await Promise.all([first.shutdown(), second.shutdown()]);
  }
});

test("concurrent server shutdowns close shared Sync cursor subscriptions", async () => {
  const { promise: bothDrained, resolve: markBothDrained } = Promise.withResolvers<void>();
  const { promise: releaseCleanup, resolve: release } = Promise.withResolvers<void>();
  let drains = 0;
  const onShutdown = () => {
    drains += 1;
    if (drains === 2) {
      markBothDrained();
    }
    return releaseCleanup;
  };
  const first = startProductionServer({
    app: new Elysia().get("/", () => "ok"),
    onShutdown,
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });
  const second = startProductionServer({
    app: new Elysia().get("/", () => "ok"),
    onShutdown,
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 2000,
  });
  let unsubscribed = false;
  const adapter: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("0"),
    beginMutation: () => Promise.reject(new Error("not used")),
    completeMutation: () => Promise.reject(new Error("not used")),
    currentCursor: () => Promise.resolve("0"),
    readChanges: () => Promise.reject(new Error("not used")),
    renewMutation: () => Promise.reject(new Error("not used")),
    scope: "host-local",
  };
  const subscription = await subscribeSyncCursor(
    {
      adapter,
      notifier: {
        publish: () => Promise.resolve(),
        subscribe: () =>
          Promise.resolve({
            unsubscribe: () => {
              unsubscribed = true;
              return Promise.resolve();
            },
          }),
      },
      principal: () => "test",
    },
    true,
    () => undefined
  );

  try {
    const shutdowns = Promise.all([first.shutdown(), second.shutdown()]);
    await bothDrained;
    release();
    await shutdowns;
    expect(unsubscribed).toBe(true);
  } finally {
    release();
    subscription.unsubscribe();
    await Promise.all([first.shutdown(), second.shutdown()]);
  }
});

test("a forced shutdown closes shared Sync state after its peer has stopped", async () => {
  const first = startProductionServer({
    app: new Elysia(),
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 50,
  });
  const second = startProductionServer({
    app: new Elysia(),
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 1000,
  });
  const close = () => undefined;
  registerBrowserEventConnection(first.server, close);
  const database = new Database(":memory:");
  migrateSqliteSync(database);
  let unsubscribed = false;
  const subscription = await subscribeSyncCursor(
    {
      adapter: sqliteSyncAdapter({ database, namespace: "forced-shutdown" }),
      notifier: {
        publish: () => Promise.resolve(),
        subscribe: () =>
          Promise.resolve({
            unsubscribe: () => {
              unsubscribed = true;
              return Promise.resolve();
            },
          }),
      },
      principal: () => "test",
    },
    true,
    () => undefined
  );
  try {
    await Promise.all([first.shutdown(), second.shutdown()]);
    expect(unsubscribed).toBe(true);
    expect(first.server.pendingRequests).toBe(0);
  } finally {
    subscription.unsubscribe();
    unregisterBrowserEventConnection(first.server, close);
    await Promise.all([first.shutdown(), second.shutdown()]);
    database.close();
  }
});

test("forcing transport shutdown keeps pending Elysia cleanup bounded", async () => {
  const { promise: release, resolve } = Promise.withResolvers<void>();
  let cleanupStarted = false;
  const app = new Elysia().onStop(() => {
    cleanupStarted = true;
    return release;
  });
  const lifecycle = startProductionServer({
    app,
    port: 0,
    preStopDelayMs: 0,
    shutdownTimeoutMs: 50,
  });
  try {
    expect(
      await Promise.race([
        lifecycle.shutdown().then(() => "stopped"),
        Bun.sleep(500).then(() => "timeout"),
      ])
    ).toBe("stopped");
    expect(cleanupStarted).toBe(true);
    expect(app.server).toBeUndefined();
    expect(lifecycle.server.pendingRequests).toBe(0);
  } finally {
    resolve();
    await app.stop(true);
    await lifecycle.shutdown();
  }
});
