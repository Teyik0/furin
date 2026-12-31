import { expect, test } from "bun:test";
import { createTmpApp, writeAppFile } from "../support/app-fixtures.ts";
import { getFreePort } from "../support/hmr.ts";
import { waitForHttp } from "../support/http.ts";
import { runCli, startProcess } from "../support/process.ts";

const browserTest = process.env.FURIN_WEBVIEW_TESTS === "1" ? test : test.skip;

function waitFor(condition: string, label: string): string {
  return `new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { clearInterval(poll); reject(new Error("${label} timed out")); }, 10000);
    const poll = setInterval(() => {
      if (${condition}) { clearTimeout(timeout); clearInterval(poll); resolve(true); }
    }, 20);
  })`;
}

browserTest(
  "a production build hydrates and navigates to an unmatched URL inside the root layout",
  async () => {
    const app = createTmpApp("cli-app");
    let server: ReturnType<typeof startProcess> | undefined;
    let view: InstanceType<typeof Bun.WebView> | undefined;
    try {
      writeAppFile(
        app.path,
        "src/pages/__root.tsx",
        `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
import { useEffect } from "react";
function Missing() {
  useEffect(() => { document.documentElement.dataset.missing = location.pathname; }, []);
  return <h1 data-testid="missing">Page missing</h1>;
}
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .loader(() => ({ name: "Shop A" }))
  .notFound(Missing)
  .layout(({ children, name }) => (
    <html lang="en">
      <head><HeadContent /></head>
      <body>
        <header data-testid="header">{name}<Link data-testid="to-nope" to={"/nope" as "/"}>nope</Link></header>
        {children}
        <Scripts />
      </body>
    </html>
  ));
`
      );
      writeAppFile(
        app.path,
        "src/pages/index.tsx",
        `import { defineRoute } from "@teyik0/furin";
import { useEffect } from "react";
export const route = defineRoute("/").config({ mode: "ssr" }).page(() => {
  useEffect(() => { document.documentElement.dataset.ready = "true"; }, []);
  return <main>Home</main>;
});
`
      );
      const build = await runCli(["build", "--target", "bun"], { cwd: app.path });
      expect(build.exitCode, build.stderr).toBe(0);
      const port = await getFreePort();
      const origin = `http://127.0.0.1:${port}`;
      server = startProcess([process.execPath, ".furin/build/bun/server.js"], {
        cwd: app.path,
        env: { NODE_ENV: "production", PORT: String(port) },
      });
      await waitForHttp(`${origin}/`, { timeoutMs: 15_000 });
      const consoleErrors: string[] = [];
      view = new Bun.WebView({
        backend: { type: "chrome", url: false },
        console: (type, ...args) => {
          if (type === "error") {
            consoleErrors.push(args.map(String).join(" "));
          }
        },
      });
      const text = (testId: string) =>
        view?.evaluate(`document.querySelector('[data-testid="${testId}"]')?.textContent`);

      // Hydration of a direct load.
      await view.navigate(`${origin}/nope`);
      await view.evaluate(
        waitFor(`document.documentElement.dataset.missing === "/nope"`, "Hydration")
      );
      expect(await text("header")).toBe("Shop Anope");
      expect(await text("missing")).toBe("Page missing");

      // Client navigation from a page.
      await view.navigate(`${origin}/`);
      await view.evaluate(
        waitFor(`document.documentElement.dataset.ready === "true"`, "Hydration")
      );
      await view.evaluate("window.__sameDocument = true");
      await view.evaluate(`document.querySelector('[data-testid="to-nope"]').click()`);
      await view.evaluate(
        waitFor(`document.querySelector('[data-testid="missing"]')`, "Client navigation")
      );
      expect(await view.evaluate("window.__sameDocument")).toBe(true);
      expect(await view.evaluate("location.pathname")).toBe("/nope");
      expect(await text("header")).toBe("Shop Anope");
      expect(consoleErrors).toEqual([]);
    } finally {
      view?.close();
      server?.kill();
      await server?.exitCode;
      app.cleanup();
    }
  },
  90_000
);
