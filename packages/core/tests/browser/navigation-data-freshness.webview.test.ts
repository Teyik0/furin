import { expect, test } from "bun:test";
import { createTmpApp, writeAppFile } from "../support/app-fixtures.ts";
import { getFreePort } from "../support/hmr.ts";
import { waitForHttp } from "../support/http.ts";
import { runCli, startProcess } from "../support/process.ts";

const browserTest = process.env.FURIN_WEBVIEW_TESTS === "1" ? test : test.skip;

browserTest(
  "a client navigation shows an ISR page's new data right after revalidateTag()",
  async () => {
    const app = createTmpApp("cli-app");
    let server: ReturnType<typeof startProcess> | undefined;
    let view: InstanceType<typeof Bun.WebView> | undefined;
    try {
      writeAppFile(
        app.path,
        "src/server.ts",
        `import { furin, revalidateTag } from "@teyik0/furin";
import { Elysia } from "elysia";
const news = globalThis as unknown as { version: number };
news.version = 1;
export default new Elysia()
  .post("/api/publish", async () => {
    news.version += 1;
    await revalidateTag("news" as never);
    return news.version;
  })
  .use(await furin({ pagesDir: "./src/pages", style: "tanstack" }));
`
      );
      writeAppFile(
        app.path,
        "src/pages/index.tsx",
        `import { defineRoute } from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
export const route = defineRoute("/").config({ mode: "ssr" }).page(() => (
  <main><p data-testid="home">home</p><Link preload={false} to="/news">News</Link></main>
));
`
      );
      writeAppFile(
        app.path,
        "src/pages/news.tsx",
        `import { defineRoute } from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
export const route = defineRoute("/news")
  .config({ mode: "isr", revalidate: 60, tags: ["news" as never] })
  .loader(() => ({ version: (globalThis as unknown as { version: number }).version }))
  .page(({ version }) => (
    <main><p data-testid="news">{\`version \${version}\`}</p><Link preload={false} to="/">Home</Link></main>
  ));
`
      );
      const build = await runCli(["build", "--target", "bun"], { cwd: app.path });
      expect(build.exitCode, build.stderr + build.stdout).toBe(0);
      const port = await getFreePort();
      const origin = `http://127.0.0.1:${port}`;
      server = startProcess([process.execPath, ".furin/build/bun/server.js"], {
        cwd: app.path,
        env: { NODE_ENV: "production", PORT: String(port) },
      });
      await waitForHttp(origin, { timeoutMs: 15_000 });
      const browser = new Bun.WebView({ backend: { type: "chrome", url: false } });
      view = browser;
      await browser.navigate(origin);
      // Client navigations: a document load would clear the marker.
      await browser.evaluate("window.sameDocument = true");
      const follow = (testId: string) =>
        browser.evaluate(`new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { clearInterval(poll); reject(new Error("No ${testId} page")); }, 10000);
          document.querySelector("main a").click();
          const poll = setInterval(() => {
            const shown = document.querySelector('[data-testid="${testId}"]');
            if (shown) { clearTimeout(timeout); clearInterval(poll); resolve(shown.textContent); }
          }, 20);
        })`);

      expect(await follow("news")).toBe("version 1");
      await follow("home");
      // Another visitor's mutation: this browser is told nothing.
      await fetch(`${origin}/api/publish`, { method: "POST" });
      // Expires the router's own 30-second memory of visited pages, not the HTTP cache.
      await browser.evaluate("(({ now }) => { Date.now = () => now() + 31_000; })(Date)");
      expect(await follow("news")).toBe("version 2");
      expect(await browser.evaluate("window.sameDocument")).toBe(true);
    } finally {
      view?.close();
      server?.kill("SIGKILL");
      await server?.exitCode;
      app.cleanup();
    }
  },
  60_000
);
