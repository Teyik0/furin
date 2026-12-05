import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { AnyElysia } from "elysia";
import type { HeadOptions } from "../../../src/client.ts";
import { __clearInstanceRegistry } from "../../../src/server/instance.ts";
import { __resetCompileContext } from "../../../src/server/internal.ts";
import { __setDevMode, IS_DEV } from "../../../src/server/runtime-env.ts";
import { parseDeferredNdjson } from "../../../src/shared/deferred-ndjson.ts";
import { mountProductionPages } from "../../support/production-app.ts";

const originalDevMode = IS_DEV;
let app: AnyElysia;

// Production: a development loader error renders the dev overlay instead.
beforeAll(async () => {
  __setDevMode(false);
  ({ app } = await mountProductionPages(
    {
      pagesDir: join(import.meta.dir, "../../fixtures/pages/route-heads"),
      prefix: "",
      style: "tanstack",
    },
    ""
  ));
});

afterAll(() => {
  __resetCompileContext();
  __clearInstanceRegistry();
  __setDevMode(originalDevMode);
});

async function documentHead(path: string): Promise<{ head: string; status: number }> {
  const response = await app.handle(new Request(`http://localhost${path}`));
  const html = await response.text();
  return {
    head: html.slice(html.indexOf("<head>"), html.indexOf("</head>")),
    status: response.status,
  };
}

const ROOT_SCRIPT = "<script>window.rootHead = true;</script>";
const DOCS_SCRIPT = "<script>window.docsHead = true;</script>";

test("the document head merges root, layout and page heads, the deepest winning", async () => {
  const { head } = await documentHead("/docs");

  expect(head.match(/<title>/g)).toHaveLength(1);
  expect(head).toContain("<title>Introduction | Docs | Furin</title>");
  expect(head).toContain('<meta content="Learn Furin" name="description"/>');
  expect(head).not.toContain("Site default");
  expect(head).toContain('<meta content="Furin" property="og:site_name"/>');
  expect(head).toContain('<meta content="noindex" name="robots"/>');
  expect(head).toContain('<link href="/docs.svg" rel="icon"/>');
  expect(head).not.toContain("/site.svg");
  expect(head).toContain('<link href="https://furin.dev/docs" rel="canonical"/>');
  expect(head.indexOf(ROOT_SCRIPT)).toBeGreaterThan(-1);
  expect(head.indexOf(DOCS_SCRIPT)).toBeGreaterThan(head.indexOf(ROOT_SCRIPT));
});

test.each([
  { path: "/docs/broken", status: 500 },
  { path: "/docs/missing", status: 404 },
])("$path keeps the heads of the segments above the failed loader", async ({ path, status }) => {
  const document = await documentHead(path);

  expect(document.status).toBe(status);
  expect(document.head).toContain("<title>Docs | Furin</title>");
  expect(document.head).not.toContain("Unreachable");
  expect(document.head).toContain('<meta content="Furin" property="og:site_name"/>');
  expect(document.head).toContain('<meta content="noindex" name="robots"/>');
});

test("an unmatched URL renders its 404 with the root head", async () => {
  const document = await documentHead("/nowhere");

  expect(document.status).toBe(404);
  expect(document.head).toContain("<title>Furin</title>");
  expect(document.head).toContain('<link href="/site.svg" rel="icon"/>');
});

test("a page without head inherits its layout's title", async () => {
  const { head } = await documentHead("/docs/plain");

  expect(head).toContain("<title>Docs | Furin</title>");
  expect(head).toContain('<meta content="Site default" name="description"/>');
});

test.each([
  { path: "/docs", title: "Introduction | Docs | Furin" },
  { path: "/docs/plain", title: "Docs | Furin" },
  { path: "/docs/broken", title: "Docs | Furin" },
  { path: "/docs/missing", title: "Docs | Furin" },
])("navigation data for $path carries the merged head", async ({ path, title }) => {
  const response = await app.handle(new Request(`http://localhost${path}?_furin=data`));
  const { syncData } = await parseDeferredNdjson(expectBody(response), undefined);
  const head = syncData.__furinHead as HeadOptions;

  expect(syncData.__furinTitle).toBe(title);
  expect(head.meta?.filter((meta) => "title" in meta)).toEqual([{ title }]);
  expect(head.meta).toContainEqual({ content: "Furin", property: "og:site_name" });
  expect(head.links).toContainEqual({ href: "/docs.svg", rel: "icon" });
});

function expectBody(response: Response): ReadableStream<Uint8Array> {
  if (response.body === null) {
    throw new Error("Expected a navigation data body.");
  }
  return response.body;
}
