import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/docs/broken")
  .config({ mode: "ssr" })
  .loader((): { never: string } => {
    throw new Error("broken loader");
  })
  .head(() => ({ meta: [{ title: "Unreachable" }] }))
  .page(() => <h1>Broken</h1>);
