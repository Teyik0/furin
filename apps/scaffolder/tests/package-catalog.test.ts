import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { getPackageCatalog, type PackageCatalog } from "../src/package-catalog.ts";

interface WorkspaceManifest {
  catalog: { [name: string]: string };
  devDependencies: { [name: string]: string };
}

interface CoreManifest {
  peerDependencies: { [name: string]: string };
}

const repoRoot = resolve(import.meta.dir, "../../..");
const RANGE_OPERATOR_RE = /^[\^~]/;

describe("package catalog", () => {
  // Furin's version comes from packages/core/package.json (src/furin-version.ts),
  // so a copy in this hand-edited catalog can only go stale.
  it("does not carry its own Furin version", () => {
    expect(Object.keys(getPackageCatalog())).not.toContain("@teyik0/furin");
  });

  // A range let a new Biome drop rules Ultracite names, which broke `bun run fix`
  // on every new app: the pair is the one this repository runs on the templates.
  it("pins the lint tools the generated-project tests run", async () => {
    const workspace: WorkspaceManifest = await Bun.file(resolve(repoRoot, "package.json")).json();
    const catalog = getPackageCatalog();
    for (const name of ["@biomejs/biome", "ultracite"] as const) {
      expect(catalog[name]).toBe(workspace.devDependencies[name] ?? "");
    }
  });

  it("resolves to versions that satisfy Furin's peer dependencies", async () => {
    const workspace: WorkspaceManifest = await Bun.file(resolve(repoRoot, "package.json")).json();
    const core: CoreManifest = await Bun.file(
      resolve(repoRoot, "packages/core/package.json")
    ).json();
    const catalog = getPackageCatalog();
    const shared = Object.keys(core.peerDependencies).filter(
      (name): name is keyof PackageCatalog => name in catalog
    );

    expect(shared).toContain("react");
    for (const name of shared) {
      const peer = core.peerDependencies[name] ?? "";
      const range = peer === "catalog:" ? (workspace.catalog[name] ?? "") : peer;
      const lowest = catalog[name].replace(RANGE_OPERATOR_RE, "");
      expect(Bun.semver.satisfies(lowest, range), `${name}@${catalog[name]} vs ${range}`).toBe(
        true
      );
    }
  });
});
