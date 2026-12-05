import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { getHmrDataSignature } from "../../../src/plugin/transform-client.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

/** Routes whose loaders import one chain of local modules: lib/m0 → m1 → … */
function appWithSharedServerGraph(routes: number, modules: number) {
  const root = mkdtempSync(join(tmpdir(), "furin-hmr-graph-"));
  temporaryDirectories.push(root);
  fs.mkdirSync(join(root, "lib"));
  for (let index = 0; index < modules; index += 1) {
    const next = index + 1 < modules ? `import { f${index + 1} } from "./m${index + 1}";\n` : "";
    const call = index + 1 < modules ? `f${index + 1}()` : "0";
    writeFileSync(
      join(root, "lib", `m${index}.ts`),
      `${next}export function f${index}() { return ${call} + ${index}; }\n`
    );
  }
  const paths = Array.from({ length: routes }, (_, index) => {
    const path = join(root, `route-${index}.tsx`);
    writeFileSync(
      path,
      `import { defineRoute } from "@teyik0/furin";
import { f0 } from "./lib/m0";
export const route = defineRoute("/r${index}").loader(() => ({ v: f0() })).page(() => null);
`
    );
    return path;
  });
  return { paths, root };
}

function readsDuring(action: () => void): string[] {
  const read = spyOn(fs, "readFileSync");
  try {
    action();
    return read.mock.calls.map(([path]) => String(path));
  } finally {
    read.mockRestore();
  }
}

test("routes sharing an unchanged server import graph read each module once", () => {
  const { paths } = appWithSharedServerGraph(4, 5);
  const sources = paths.map((path) => fs.readFileSync(path, "utf8"));
  const reads = readsDuring(() => {
    for (const [index, path] of paths.entries()) {
      getHmrDataSignature(sources[index] ?? "", path);
    }
  });
  expect(reads.filter((path) => path.includes(`${sep}lib${sep}`))).toHaveLength(5);
});

test("an edited server module is read again and changes the signature", () => {
  const { paths, root } = appWithSharedServerGraph(1, 3);
  const path = paths[0] ?? "";
  const source = fs.readFileSync(path, "utf8");
  const before = getHmrDataSignature(source, path);
  writeFileSync(join(root, "lib", "m2.ts"), "export function f2() { return 42; }\n");
  const reads = readsDuring(() => {
    expect(getHmrDataSignature(source, path)).not.toBe(before);
  });
  expect(reads.filter((read) => read.includes(`${sep}lib${sep}`))).toEqual([join(root, "lib", "m2.ts")]);
});

test("a server import whose bytes change only in invalid UTF-8 changes the signature", () => {
  const root = mkdtempSync(join(tmpdir(), "furin-hmr-graph-"));
  temporaryDirectories.push(root);
  const payload = join(root, "payload.bin");
  const path = join(root, "route.tsx");
  const source = `import { defineRoute } from "@teyik0/furin";
import payload from "./payload.bin";
export const route = defineRoute("/").loader(() => ({ payload })).page(() => null);
`;
  writeFileSync(path, source);
  writeFileSync(payload, new Uint8Array([0x61, 0xff]));
  fs.utimesSync(payload, 1_000, 1_000);
  const before = getHmrDataSignature(source, path);
  writeFileSync(payload, new Uint8Array([0x61, 0xfe]));
  fs.utimesSync(payload, 2_000, 2_000);
  expect(getHmrDataSignature(source, path)).not.toBe(before);
});
