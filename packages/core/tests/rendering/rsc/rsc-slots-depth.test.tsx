import { expect, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { CompositeComponent, type CompositeComponentSource } from "../../../src/rsc/shared.tsx";
import { RSC_SOURCE, SLOT_MARKER } from "../../../src/rsc/symbols.ts";

function source(tree: ReactNode): CompositeComponentSource<{ children?: ReactNode }> {
  const decoded = Promise.resolve(tree) as Promise<unknown> & { status: string; value: unknown };
  decoded.status = "fulfilled";
  decoded.value = tree;
  return { [RSC_SOURCE]: { bytes: new Uint8Array(), kind: "composite", tree: decoded } };
}

test("fills a slot at the bottom of a deep server tree in linear time", () => {
  let tree: ReactNode = createElement(SLOT_MARKER, { args: [], name: "children" });
  for (let depth = 0; depth < 1500; depth += 1) {
    tree = createElement("div", null, tree);
  }
  const src = source(tree);

  const startedAt = performance.now();
  const html = renderToString(
    createElement(CompositeComponent, { src }, createElement("b", null, "client"))
  );

  expect(html).toContain("<b>client</b>");
  // Quadratic slot detection takes seconds at this depth; linear takes milliseconds.
  expect(performance.now() - startedAt).toBeLessThan(400);
});
