import { expect, test } from "bun:test";
import { defineRoute } from "../../src/furin.ts";

function assertExpireTypes() {
  defineRoute("/").config({ mode: "isr", revalidate: 60, expire: 300 });
  defineRoute("/").config({
    mode: "ssr",
    // @ts-expect-error expire bounds the stale window of an ISR render
    expire: 300,
  });
  defineRoute("/").config({
    mode: "ssg",
    // @ts-expect-error expire bounds the stale window of an ISR render
    expire: 300,
  });
}

test("only ISR routes declare expire", () => {
  expect(assertExpireTypes).toBeFunction();
});

test("expire is carried to the route", () => {
  const route = defineRoute("/")
    .config({ mode: "isr", revalidate: 60, expire: 300 })
    .page(() => null);
  expect(route.expire).toBe(300);
});

test("expire must be later than revalidate", () => {
  expect(() => defineRoute("/").config({ mode: "isr", revalidate: 60, expire: 60 })).toThrow(
    "[furin] expire must be a whole number of seconds greater than revalidate (60)."
  );
  expect(() =>
    defineRoute("/").config({ mode: "isr", revalidate: 60, expire: Number.NaN })
  ).toThrow("[furin] expire must be a whole number of seconds greater than revalidate (60).");
  expect(() =>
    defineRoute("/").config({ mode: "isr", revalidate: 60, expire: Number.POSITIVE_INFINITY })
  ).toThrow("[furin] expire must be a whole number of seconds greater than revalidate (60).");
  expect(() => defineRoute("/").config({ mode: "isr", revalidate: 1, expire: 1.5 })).toThrow(
    "[furin] expire must be a whole number of seconds greater than revalidate (1)."
  );
});
