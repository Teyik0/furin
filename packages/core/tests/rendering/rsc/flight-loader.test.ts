import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flightLoaderPlugin } from "../../../src/rsc/build/flight-loader.ts";

const CODEC = "react-server-dom-webpack-server.node.production.js";
const directory = mkdtempSync(join(tmpdir(), "furin-flight-loader-"));

afterAll(() => {
  rmSync(directory, { force: true, recursive: true });
});

function buildCodec(source: string): Promise<Bun.BuildOutput> {
  writeFileSync(join(directory, CODEC), source);
  writeFileSync(join(directory, "entry.js"), `import "./${CODEC}";`);
  return Bun.build({
    entrypoints: [join(directory, "entry.js")],
    external: ["react", "react-dom"],
    throw: false,
    outdir: join(directory, "out"),
    plugins: [flightLoaderPlugin()],
    target: "bun",
  });
}

const installed = readFileSync(
  join(import.meta.dir, "../../../node_modules/react-server-dom-webpack/cjs", CODEC),
  "utf8"
);

test("patches the installed Flight server codec", async () => {
  expect((await buildCodec(installed)).success).toBe(true);
});

test.each([
  ["a bracket read", 'globalThis.x = globalThis["$$typeof"];'],
  ["a destructured read", "const { $$typeof: tag } = globalThis; globalThis.x = tag;"],
])("refuses a Flight server codec that adds %s of a reference field", async (_name, read) => {
  const { logs, success } = await buildCodec(`${installed}\n${read}`);

  expect(success).toBe(false);
  expect(logs.map(({ message }) => message).join("\n")).toContain(
    "[furin/rsc] Unsupported Flight server codec"
  );
});
