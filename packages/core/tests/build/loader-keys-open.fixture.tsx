import { defineRoute } from "../../src/furin.ts";

export const route = defineRoute("/")
  .config({ mode: "ssr" })
  .loader(() => JSON.parse('{"user":"Alice"}'))
  .page(() => null);
