import { expect, test } from "bun:test";
import { getExternalUrl } from "../src/runtime";

test("SDK native JSON navigation and popup events open only safe external URLs", () => {
  const origin = "http://127.0.0.1:12345";
  const bootstrapOrigin = "http://127.0.0.1:12346";
  const localOrigins = [origin, bootstrapOrigin];
  expect(getExternalUrl('{"url":"https://example.com","allowed":false}', localOrigins)).toBe(
    "https://example.com/"
  );
  expect(getExternalUrl({ url: "mailto:test@example.com" }, localOrigins)).toBe(
    "mailto:test@example.com"
  );
  expect(getExternalUrl({ url: `${origin}/api` }, localOrigins)).toBeUndefined();
  expect(
    getExternalUrl(
      JSON.stringify({ url: `${bootstrapOrigin}/bootstrap-secret`, allowed: true }),
      localOrigins
    )
  ).toBeUndefined();
  expect(getExternalUrl({ url: "file:///etc/passwd" }, localOrigins)).toBeUndefined();
  expect(getExternalUrl("javascript:alert(1)", localOrigins)).toBeUndefined();
});
