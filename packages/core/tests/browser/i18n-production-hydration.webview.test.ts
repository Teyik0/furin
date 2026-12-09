import { expect, test } from "bun:test";
import { createTmpApp, writeAppFile } from "../support/app-fixtures.ts";
import { getFreePort } from "../support/hmr.ts";
import { waitForHttp } from "../support/http.ts";
import { runCli, startProcess } from "../support/process.ts";

const browserTest = process.env.FURIN_WEBVIEW_TESTS === "1" ? test : test.skip;

browserTest(
  "a production build hydrates a furin({ i18n }) page that reads getLocale() while rendering",
  async () => {
    const app = createTmpApp("cli-app");
    let server: ReturnType<typeof startProcess> | undefined;
    let view: InstanceType<typeof Bun.WebView> | undefined;
    try {
      writeAppFile(
        app.path,
        "src/server.ts",
        `import { furin } from "@teyik0/furin";
import { Elysia } from "elysia";
const i18n = {
  locales: ["en", "fr"],
  resolve: async () => ({ defaultLocale: "en", locales: ["en", "fr"] }),
  tags: ["locales"],
};
const app = new Elysia().use(await furin({ i18n, pagesDir: "./src/pages", style: "tanstack" }));
if (import.meta.main) {
  app.listen(Number(process.env.PORT));
}
export default app;
`
      );
      writeAppFile(
        app.path,
        "src/pages/index.tsx",
        `import { defineRoute, getLocale } from "@teyik0/furin";
import { useEffect } from "react";
export const route = defineRoute("/").config({ mode: "ssr" }).page(() => {
  useEffect(() => { document.documentElement.dataset.ready = "true"; }, []);
  return <main data-testid="locale">{getLocale()}</main>;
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
      await waitForHttp(`${origin}/en`, { timeoutMs: 15_000 });
      view = new Bun.WebView({ backend: { type: "chrome", url: false } });
      await view.navigate(`${origin}/fr`);
      await view.evaluate(`new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { clearInterval(poll); reject(new Error("Hydration timed out")); }, 10000);
      const poll = setInterval(() => {
        if (document.documentElement.dataset.ready === "true") {
          clearTimeout(timeout); clearInterval(poll); resolve(true);
        }
      }, 20);
    })`);
      expect(
        await view.evaluate("document.querySelector('[data-testid=\"locale\"]').textContent")
      ).toBe("fr");
    } finally {
      view?.close();
      server?.kill();
      await server?.exitCode;
      app.cleanup();
    }
  },
  60_000
);
