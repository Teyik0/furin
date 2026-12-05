import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFlightCodec } from "../../../src/rsc/build/index.ts";

const outDir = mkdtempSync(join(tmpdir(), "furin-rsc-react-"));

afterAll(() => {
  rmSync(outDir, { force: true, recursive: true });
});

async function runScenario(env: Record<string, string>): Promise<unknown> {
  const child = Bun.spawn(
    [process.execPath, fileURLToPath(new URL("./rsc-server-react.scenario.tsx", import.meta.url))],
    { env: { ...process.env, ...env }, stderr: "pipe", stdout: "pipe" }
  );
  const [exitCode, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(stderr);
  }
  return JSON.parse(stdout);
}

const expected = { cached: true, fetches: 1, id: true, used: true };

test("server trees use the app's React for use(), useId() and furin cache() with the dev codec", async () => {
  expect(await runScenario({ FURIN_RSC_CODEC_PATH: "" })).toEqual(expected);
});

test("server trees use the app's React for use(), useId() and furin cache() with the production codec", async () => {
  await buildFlightCodec(outDir, undefined);

  expect(
    await runScenario({
      FURIN_RSC_CODEC_PATH: join(outDir, "server-codec.js"),
      NODE_ENV: "production",
    })
  ).toEqual(expected);
}, 30_000);
