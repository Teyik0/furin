import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/dashboard/")
  .config({ mode: "ssr" })
  .page(() => <p>Dashboard</p>);
