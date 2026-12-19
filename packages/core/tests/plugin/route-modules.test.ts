import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRouteModule } from "../../src/plugin/route-modules.ts";
import { createTmpApp, writeAppFile } from "../support/app-fixtures.ts";

test("a route module shares the identity of its path, then reloads after an edit", async () => {
  const app = createTmpApp("cli-app");
  try {
    const path = join(app.path, "src/pages/edited.ts");
    writeAppFile(app.path, "src/pages/edited.ts", "export const version = 1;");
    const first = await loadRouteModule(path);
    expect(first).toBe(await import(path));

    writeFileSync(path, "export const version = 'edited';");
    expect(await loadRouteModule(path)).toMatchObject({ version: "edited" });
  } finally {
    app.cleanup();
  }
});
