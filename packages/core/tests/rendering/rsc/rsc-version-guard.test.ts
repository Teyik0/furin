import { afterAll, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("../../../src/rsc/version.ts", () => ({
  assertInstalledRscVersions: () =>
    Promise.reject(new Error("[furin/rsc] RSC requires a supported patched React 19 version.")),
}));

const { buildFlightCodec } = await import("../../../src/rsc/build/index.ts");
const { renderServerComponent } = await import("../../../src/rsc.tsx");
const outDir = mkdtempSync(join(tmpdir(), "furin-rsc-guard-"));

afterAll(() => {
  rmSync(outDir, { force: true, recursive: true });
});

test("the Flight codec build used by production and static exports checks React versions", async () => {
  await expect(buildFlightCodec(outDir, undefined)).rejects.toThrow("supported patched React 19");
});

test("the development Flight codec checks React versions before it builds", async () => {
  process.env.FURIN_RSC_CODEC_PATH = "";

  await expect(renderServerComponent("codec")).rejects.toThrow("supported patched React 19");
});
