import { expect, test } from "bun:test";
import { sqlite } from "../src/db";

test("the test database lives in memory, not in a file shared by the test workers", () => {
  expect(sqlite.query<{ file: string }, []>("PRAGMA database_list").get()?.file).toBe("");
});
