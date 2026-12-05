import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { resolve } from "node:path";
import { createContext } from "../src/pipeline/context.ts";
import { stage2Selection } from "../src/pipeline/stages/2-selection.ts";
import { stage4Deps } from "../src/pipeline/stages/4-deps.ts";

const corePackagePath = resolve(import.meta.dir, "../../../packages/core/package.json");

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

describe("stage4Deps", () => {
  // Furin prereleases are published under the `next` dist-tag, so npm's
  // `latest` can point to a release that predates the template APIs.
  it("pins Furin to the version this scaffolder ships with, whatever npm tags latest", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ version: "0.1.0-alpha.4" })
    );
    const { version }: { version: string } = await Bun.file(corePackagePath).json();
    const ctx = createContext({ routeStyle: "tanstack", templateId: "simple" });
    await stage2Selection(ctx);

    stage4Deps(ctx);

    expect(ctx.furinVersion).toBe(`^${version}`);
    expect(ctx.dependencies["@teyik0/furin"]).toBe(`^${version}`);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
