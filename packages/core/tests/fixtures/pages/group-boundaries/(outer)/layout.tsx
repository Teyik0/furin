import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/(outer)")
  .config({ mode: "ssr" })
  .error(({ error }) => <p data-fallback="outer">{error.message}</p>)
  .notFound(() => <p data-fallback="outer-not-found">missing page</p>)
  .layout(({ children }) => children);
