import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AnyElysia } from "elysia";
import { __resetCacheState } from "../../../src/server/cache/index.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { mountProductionPages } from "../../support/production-app.ts";

// Inside the package so the fixture resolves `@teyik0/furin` and React.
const TMP_ROOT = join(import.meta.dir, "../../../.tmp-tests");

// Without furin({ i18n }), `locale` is an ordinary loader field and param name.
const FILES: { [path: string]: string } = {
  "__root.tsx": `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .loader(() => ({ locale: "root" }))
  .layout(({ children, locale }) => (
    <html><head><HeadContent /></head><body><p>root:{locale}</p>{children}<Scripts /></body></html>
  ));`,
  "inherit.tsx": `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/inherit")
  .config({ mode: "ssr" })
  .loader(async ({ locale }) => ({ seen: await locale }))
  .page(({ seen }) => <p>seen:{seen}</p>);`,
  "$locale/count.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/$locale/count")
  .config({ params: t.Object({ locale: t.Numeric() }) })
  .page(({ params }) => <p>count:{typeof params.locale}</p>);`,
  "$locale/post/$id.tsx": `import { defineRoute } from "@teyik0/furin";
import { t } from "elysia";
export const route = defineRoute("/$locale/post/$id")
  .config({
    dynamicParams: false,
    mode: "ssg",
    params: t.Object({ id: t.String(), locale: t.String() }),
  })
  .staticParams(() => [{ id: "1", locale: "en" }])
  .page(({ params }) => <p>post:{params.locale}</p>);`,
};

describe("a `locale` loader field or param without furin({ i18n })", () => {
  let pagesDir: string;
  let app: AnyElysia;
  let originalDevMode: boolean;
  const get = (path: string) => app.handle(new Request(`http://localhost${path}`));

  beforeAll(async () => {
    originalDevMode = IS_DEV;
    __setDevMode(false);
    mkdirSync(TMP_ROOT, { recursive: true });
    pagesDir = mkdtempSync(join(TMP_ROOT, "locale-without-i18n-"));
    for (const [path, source] of Object.entries(FILES)) {
      mkdirSync(dirname(join(pagesDir, path)), { recursive: true });
      writeFileSync(join(pagesDir, path), source);
    }
    ({ app } = await mountProductionPages({ pagesDir, prefix: "", style: "tanstack" }, "test"));
  });

  afterAll(() => {
    __resetCacheState();
    __resetCompileContext();
    __clearInstanceRegistry();
    __setDevMode(originalDevMode);
    if (typeof pagesDir === "string") {
      rmSync(pagesDir, { force: true, recursive: true });
    }
  });

  test("a loader inherits its parent's `locale` field", async () => {
    const response = await get("/inherit");

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("seen:<!-- -->root");
  });

  test("a `locale` param keeps its schema's output", async () => {
    expect(await (await get("/42/count")).text()).toContain("count:<!-- -->number");
  });

  test("dynamicParams: false knows a `locale` param's values", async () => {
    expect((await get("/en/post/1")).status).toBe(200);
    expect((await get("/fr/post/1")).status).toBe(404);
  });
});
