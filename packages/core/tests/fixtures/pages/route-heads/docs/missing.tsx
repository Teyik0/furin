import { defineRoute, notFound } from "@teyik0/furin";

export const route = defineRoute("/docs/missing")
  .config({ mode: "ssr" })
  .loader((): { never: string } => {
    throw notFound();
  })
  .head(() => ({ meta: [{ title: "Unreachable" }] }))
  .page(() => <h1>Missing</h1>);
