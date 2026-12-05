import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/docs/plain")
  .config({ mode: "ssr" })
  .page(() => <h1>Plain</h1>);
