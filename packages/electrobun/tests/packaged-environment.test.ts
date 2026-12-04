import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { standardLaunchFixture, waitForFixture } from "./fixtures/standard-launch";

test("a packaged app ignores the development environment variables of its launcher", async () => {
  const fixture = await standardLaunchFixture({ mode: "build" });
  let channelConnections = 0;
  const channel = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      channelConnections += 1;
      return server.upgrade(request) ? undefined : new Response("no");
    },
    websocket: {
      message() {
        // A packaged app must never connect, so nothing is answered.
      },
    },
  });
  const foreign = join(fixture.launchHome, "foreign-state");
  const settings = join(fixture.launchHome, "dev.json");
  await mkdir(foreign, { recursive: true });
  await writeFile(
    settings,
    JSON.stringify({
      config: { app: { identifier: "local.furin.launch", name: "Fixture" } },
      dataDir: foreign,
      root: fixture.launchHome,
    })
  );
  const host = fixture.launch({
    FURIN_DESKTOP_DEV: settings,
    FURIN_DESKTOP_CHANNEL: JSON.stringify({ url: `ws://127.0.0.1:${channel.port}/` }),
    FURIN_NATIVE_TEST_SCRIPT: "native-test.js",
    FURIN_RESTART_DATA_DIR: foreign,
  });
  try {
    await waitForFixture(async () => {
      if (host.child.exitCode !== null) {
        throw new Error((await host.output).join("\n"));
      }
      return Bun.file(join(fixture.root, "window-url")).exists();
    }, Boolean);
    const backend = (await Bun.file(join(fixture.root, "backend.json")).json()) as {
      dataDir: string;
    };
    expect(backend.dataDir).toBe(join(fixture.launchHome, "sdk-data", "local.furin.launch"));
    expect(channelConnections).toBe(0);
    await Bun.sleep(50);
    expect(await Bun.file(join(fixture.root, "test-scripts")).exists()).toBe(false);
  } finally {
    await host.stop("SIGTERM");
    channel.stop(true);
    await fixture.close();
  }
});
