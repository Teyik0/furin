import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/docs/")
  .config({ mode: "ssr" })
  .loader(() => ({ heading: "Introduction" }))
  .head(({ heading, section }) => ({
    links: [{ href: "https://furin.dev/docs", rel: "canonical" }],
    meta: [
      { title: `${heading} | ${section} | Furin` },
      { content: "Learn Furin", name: "description" },
    ],
  }))
  .page(({ heading }) => <h1>{heading}</h1>);
