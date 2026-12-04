import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/(outer)/(inner)/detail/")
  .config({ mode: "ssr" })
  .error(() => <p data-fallback="detail">Detail error</p>)
  .page(() => <p>Detail page</p>);
