/**
 * Renders a page with loaders in a process where `@opentelemetry/api` is not
 * installed: prints whether the package resolves, then the response status
 * and whether the page rendered its loader data.
 */
import { plugin } from "bun";

const OPENTELEMETRY = /[\\/]node_modules[\\/]@opentelemetry[\\/]/;

plugin({
  name: "opentelemetry-not-installed",
  setup(build) {
    // onLoad: Bun 1.4.4 does not run onResolve for a package that resolves.
    build.onLoad({ filter: OPENTELEMETRY }, () => {
      throw new Error("Cannot find package '@opentelemetry/api'");
    });
  },
});

try {
  require("@opentelemetry/api");
  console.log("@opentelemetry/api resolved");
} catch {
  console.log("@opentelemetry/api missing");
}
const { defineRootRoute, defineRoute, HeadContent, Scripts } = await import(
  "../../../src/furin.ts"
);
const { __setDevMode } = await import("../../../src/server/runtime-env.ts");
const { mountProductionApp } = await import("../../support/production-app.ts");

__setDevMode(false);
const root = defineRootRoute()
  .config({ mode: "ssr" })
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
const layout = defineRoute("/tracing/dash")
  .config({ mode: "ssr" })
  .loader(() => ({ section: "Dashboard" }))
  .layout(({ children }) => <section>{children}</section>);
const page = defineRoute("/tracing/dash/home")
  .config({ mode: "ssr" })
  .loader(() => ({ greeting: "hello" }))
  .page(({ greeting }) => <p>{greeting}</p>);
const { app } = await mountProductionApp({
  buildId: "test",
  pages: [{ layout: { route: layout, segment: "dash" }, pattern: "/home", route: page }],
  root,
});
const response = await app.handle(new Request("http://localhost/home"));
console.log(response.status, (await response.text()).includes("<p>hello</p>"));
