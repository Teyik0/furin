import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/dashboard")
  .config({ mode: "ssr" })
  .loader(async () => ({ org: "acme" }))
  .layout(({ children }) => <main>{children}</main>);
