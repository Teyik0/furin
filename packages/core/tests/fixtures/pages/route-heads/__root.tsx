import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";

export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .head(() => ({
    links: [{ href: "/site.svg", rel: "icon" }],
    meta: [
      { title: "Furin" },
      { content: "Site default", name: "description" },
      { content: "Furin", property: "og:site_name" },
    ],
    scripts: [{ children: "window.rootHead = true;" }],
  }))
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  ));
