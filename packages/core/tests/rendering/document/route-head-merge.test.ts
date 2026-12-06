import { expect, test } from "bun:test";
import type {
  RuntimeData,
  RuntimePage,
  RuntimeRoute,
} from "../../../src/client/internal/runtime-types.ts";
import type { HeadOptions } from "../../../src/client.ts";
import { resolveRouteHead } from "../../../src/server/render/route-head.ts";

function mergedHead(layout: HeadOptions, page: HeadOptions): HeadOptions | undefined {
  const root = { head: () => layout } as unknown as RuntimeRoute;
  return resolveRouteHead(
    [root],
    { head: () => page } as unknown as RuntimePage,
    {} as RuntimeData,
    2,
    undefined
  ).head;
}

test("a page's link-tagged meta canonical replaces its layout's", () => {
  const head = mergedHead(
    { meta: [{ href: "/", rel: "canonical", tagName: "link" }] },
    { meta: [{ href: "/docs", rel: "canonical", tagName: "link" }] }
  );

  expect(head?.meta).toEqual([{ href: "/docs", rel: "canonical", tagName: "link" }]);
});
