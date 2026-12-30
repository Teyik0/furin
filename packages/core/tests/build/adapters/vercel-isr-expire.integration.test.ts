import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildApp } from "../../../src/build/index.ts";
import { createTmpApp, writeAppFile } from "../../support/app-fixtures.ts";
import { withBuildStub } from "../../support/with-build-stub.ts";

function isrPage(config: string): string {
  return [
    'import { defineRoute } from "@teyik0/furin";',
    `export const route = defineRoute("/news/").config(${config}).loader(() => ({ at: Date.now() })).page(({ at }) => <main>{at}</main>);`,
  ].join("\n");
}

async function newsPrerenderConfig(config: string): Promise<{ [key: string]: unknown }> {
  const app = createTmpApp("cli-app");
  try {
    writeAppFile(app.path, "src/pages/news/index.tsx", isrPage(config));
    await withBuildStub(() => buildApp({ rootDir: app.path, target: "vercel" }));
    const functions = join(app.path, ".vercel/output/functions");
    return JSON.parse(readFileSync(join(functions, "news-isr.prerender-config.json"), "utf8"));
  } finally {
    app.cleanup();
  }
}

test("Vercel receives an ISR page's expire as its prerender staleExpiration", async () => {
  const config = await newsPrerenderConfig('{ mode: "isr", revalidate: 60, expire: 300 }');
  expect(config.expiration).toBe(60);
  expect(config.staleExpiration).toBe(300);
});

test("an ISR page without expire leaves staleExpiration to Vercel", async () => {
  const config = await newsPrerenderConfig('{ mode: "isr", revalidate: 60 }');
  expect(config.expiration).toBe(60);
  expect(config).not.toHaveProperty("staleExpiration");
});
