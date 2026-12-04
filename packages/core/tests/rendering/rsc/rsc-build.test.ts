import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFlightCodec } from "../../../src/rsc/build";
import { environmentGuardPlugin } from "../../../src/rsc/build/environment";
import { resolveBuiltCodecPath, resolveConfiguredCodecPath } from "../../../src/rsc/codec";
import { assertCompatibleRscVersions } from "../../../src/rsc/version";

const paths: string[] = [];
const VERSION_MISMATCH_RE = /must match exactly/;

afterEach(() => {
  for (const path of paths.splice(0)) {
    rmSync(path, { force: true, recursive: true });
  }
});

function buildProtectedImport(graph: "client" | "rsc", specifier: string) {
  const root = mkdtempSync(join(tmpdir(), "furin-rsc-guard-"));
  paths.push(root);
  const entry = join(root, "entry.ts");
  writeFileSync(entry, `import ${JSON.stringify(specifier)};`);
  return Bun.build({
    conditions: graph === "rsc" ? ["react-server"] : undefined,
    entrypoints: [entry],
    outdir: join(root, "out"),
    plugins: [environmentGuardPlugin(graph)],
    target: graph === "client" ? "browser" : "bun",
  });
}

describe("RSC graph environment guards", () => {
  test("emits the Flight codec next to the production server bundle", async () => {
    const root = mkdtempSync(join(tmpdir(), "furin-rsc-build-"));
    paths.push(root);

    await buildFlightCodec(root, undefined);

    expect(existsSync(join(root, "server-codec.js"))).toBe(true);
    expect(readFileSync(join(root, "server-codec.js"), "utf8")).not.toContain(
      "Flight payload exceeds"
    );
  });

  test("uses an explicitly configured prebuilt Flight codec", () => {
    const root = mkdtempSync(join(tmpdir(), "furin-rsc-codec-"));
    paths.push(root);
    const codecPath = join(root, "server-codec.js");
    writeFileSync(codecPath, "export const renderFlight = () => null;");

    expect(resolveConfiguredCodecPath(codecPath)).toBe(codecPath);
  });

  test("leaves no temporary directory behind when it builds the Flight codec on demand", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "furin-rsc-tmpdir-"));
    paths.push(temporaryRoot);
    const rscEntry = join(import.meta.dir, "../../../src/rsc.tsx");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { renderServerComponent } = await import(${JSON.stringify(rscEntry)}); await renderServerComponent("codec");`,
      ],
      {
        env: { ...process.env, FURIN_RSC_CODEC_PATH: "", TMPDIR: temporaryRoot },
        stderr: "pipe",
      }
    );
    const [status, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);

    expect({ errors, status }).toEqual({ errors: "", status: 0 });
    expect(readdirSync(temporaryRoot)).toEqual([]);
  });

  test("treats a blank configured Flight codec path as unset", () => {
    expect(resolveConfiguredCodecPath("   ")).toBeUndefined();
  });

  test("resolves the Flight codec next to a compiled executable", () => {
    const moduleDir = mkdtempSync(join(tmpdir(), "furin-rsc-module-"));
    const executableDir = mkdtempSync(join(tmpdir(), "furin-rsc-executable-"));
    paths.push(moduleDir, executableDir);
    const codecPath = join(executableDir, "server-codec.js");
    writeFileSync(codecPath, "export const renderFlight = () => null;");

    expect(resolveBuiltCodecPath(moduleDir, join(executableDir, "server"))).toBe(codecPath);
  });

  test("rejects mismatched React and Flight codec versions", () => {
    expect(() =>
      assertCompatibleRscVersions({
        react: "19.2.7",
        reactDom: "19.2.7",
        reactServerDom: "19.2.6",
      })
    ).toThrow(VERSION_MISMATCH_RE);
  });

  test("rejects insecure React 19.2.0 prerelease patch variants", () => {
    expect(() =>
      assertCompatibleRscVersions({
        react: "19.2.0-canary-1",
        reactDom: "19.2.0-canary-1",
        reactServerDom: "19.2.0-canary-1",
      })
    ).toThrow("supported patched React 19 version");
  });

  test("accepts only patched supported React 19 release lines", () => {
    for (const version of ["19.0.9", "19.1.10", "19.2.9", "19.2.10", "19.3.1", "19.3.2"]) {
      expect(() =>
        assertCompatibleRscVersions({ react: version, reactDom: version, reactServerDom: version })
      ).not.toThrow();
    }
    // GHSA-xqc2-xf4c-x3h3 (CVE-2026-126187) affects every release below these floors.
    for (const version of [
      "19.0.8",
      "19.1.9",
      "19.2.8",
      "19.3.0",
      "19.2.6-canary.1",
      "19.4.0",
      "20.0.0",
      "19.2",
    ]) {
      expect(() =>
        assertCompatibleRscVersions({ react: version, reactDom: version, reactServerDom: version })
      ).toThrow("supported patched React 19 version");
    }
  });

  test("rejects server-only modules from the browser graph", async () => {
    await expect(buildProtectedImport("client", "furin/server-only")).rejects.toThrow();
  });

  test("rejects client-only modules from the RSC graph", async () => {
    await expect(buildProtectedImport("rsc", "furin/client-only")).rejects.toThrow();
  });
});
