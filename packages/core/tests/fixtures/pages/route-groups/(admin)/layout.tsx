import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/(admin)")
  .config({ mode: "ssr" })
  .loader(() => ({ group: "admin" }))
  .error(({ error }) => <p>Admin error: {error.message}</p>)
  .notFound(() => <p>Admin not found</p>)
  .layout(({ children }) => <section data-group="admin">{children}</section>);
