import { defineRoute, notFound } from "@teyik0/furin";

export const route = defineRoute("/(outer)/(inner)")
  .config({ mode: "ssr" })
  .error(({ error }) => {
    if (error.message === "bubble") {
      throw new Error(error.message);
    }
    return <p data-fallback="inner">{error.message}</p>;
  })
  .notFound(({ error }): never => notFound(error))
  .layout(({ children }) => children);
