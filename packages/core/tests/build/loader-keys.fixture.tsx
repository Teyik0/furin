import { defer, defineRoute } from "../../src/furin.ts";

export const route = defineRoute("/")
  .config({ mode: "ssr" })
  .loader(async () => defer({ stats: Promise.resolve(1), user: "Alice" }))
  .page(() => null);
