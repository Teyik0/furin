import { expect, test } from "bun:test";
import { toCrossJSON } from "seroval";
import { QueryStore } from "../../../src/client/query-store.ts";
import { restoreStoredReads } from "../../../src/server/render/ppr-document.ts";

const url = "http://localhost/products";

test("unreadable stored PPR reads restore nothing instead of failing the resume", () => {
  const store = new QueryStore(undefined, undefined);
  const encoded = (value: unknown) => JSON.stringify(toCrossJSON(value));
  for (const stored of ["not json", encoded([null]), encoded([{ url: "::" }]), encoded({})]) {
    expect(() => restoreStoredReads(store, stored)).not.toThrow();
  }
  expect(store.snapshot(url).data).toBeUndefined();
});
