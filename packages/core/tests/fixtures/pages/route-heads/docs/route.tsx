import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/docs")
  .config({ mode: "ssr" })
  .loader(() => ({ section: "Docs" }))
  .head(({ section }) => ({
    links: [{ href: "/docs.svg", rel: "icon" }],
    meta: [{ title: `${section} | Furin` }, { content: "noindex", name: "robots" }],
    scripts: [{ children: "window.docsHead = true;" }],
  }))
  .layout(({ children }) => <section>{children}</section>);
