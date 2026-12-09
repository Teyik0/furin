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

browserTest(
  "a client navigation to another locale re-renders compiler-memoized components that read getLocale()",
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
      writeAppFile(app.path, "src/style.css", "body { color: rgb(1, 2, 3); }");
      // A message reads a global locale, as Paraglide's overwriteGetLocale(getLocale) does.
      writeAppFile(
        app.path,
        "src/cart-label.tsx",
        `import { getLocale } from "@teyik0/furin";
import { useState } from "react";
const cart = () => (getLocale() === "fr" ? "Panier" : "Cart");
export function CartLabel({ className }: { className: string }) {
  const [count] = useState(0);
  return <span className={className} data-testid="cart">{cart()}{count || null}</span>;
}
`
      );
      writeAppFile(
        app.path,
        "src/pages/__root.tsx",
        `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
import { CartLabel } from "../cart-label";
import "../style.css";
export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .layout(({ children }) => (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <header>
          <CartLabel className="nav" />
          <Link data-testid="to-b" to="/b">B</Link>
          <Link data-testid="to-fr" locale="fr" to="/b">FR</Link>
        </header>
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
import "../home.css";
export const route = defineRoute("/").config({ mode: "ssr" }).page(() => {
  useEffect(() => { document.documentElement.dataset.ready = "true"; }, []);
  return <main>Home</main>;
});
`
      );
      // Route CSS: the home page's stylesheet must stay off on /b, across the locale switch too.
      writeAppFile(app.path, "src/home.css", "body { background-color: rgb(9, 9, 9); }");
      writeAppFile(app.path, "src/b.css", "main { color: rgb(4, 5, 6); }");
      writeAppFile(
        app.path,
        "src/pages/b.tsx",
        `import { defineRoute } from "@teyik0/furin";
import "../b.css";
export const route = defineRoute("/b").config({ mode: "ssr" }).page(() => <main data-testid="b">B</main>);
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
      await view.navigate(`${origin}/en`);
      await view.evaluate(`new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { clearInterval(poll); reject(new Error("Hydration timed out")); }, 10000);
      const poll = setInterval(() => {
        if (document.documentElement.dataset.ready === "true") {
          clearTimeout(timeout); clearInterval(poll); resolve(true);
        }
      }, 20);
    })`);
      expect(
        await view.evaluate("document.querySelector('[data-testid=\"cart\"]').textContent")
      ).toBe("Cart");
      const navigate = async (testId: string, pathname: string) => {
        await view?.evaluate(`document.querySelector('[data-testid="${testId}"]').click()`);
        await view?.evaluate(`new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { clearInterval(poll); reject(new Error("Navigation timed out")); }, 10000);
      const poll = setInterval(() => {
        if (location.pathname === "${pathname}" && document.querySelector('[data-testid="b"]')) {
          clearTimeout(timeout); clearInterval(poll); resolve(true);
        }
      }, 20);
    })`);
        await Bun.sleep(200);
      };
      await view.evaluate("window.__sameDocument = true");
      await navigate("to-b", "/en/b");
      await navigate("to-fr", "/fr/b");
      expect(await view.evaluate("window.__sameDocument")).toBe(true);
      expect(
        await view.evaluate("document.querySelector('[data-testid=\"cart\"]').textContent")
      ).toBe("Panier");
      expect(await view.evaluate("getComputedStyle(document.body).color")).toBe("rgb(1, 2, 3)");
      expect(await view.evaluate("getComputedStyle(document.querySelector('main')).color")).toBe(
        "rgb(4, 5, 6)"
      );
      expect(await view.evaluate("getComputedStyle(document.body).backgroundColor")).toBe(
        "rgba(0, 0, 0, 0)"
      );
    } finally {
      view?.close();
      server?.kill();
      await server?.exitCode;
      app.cleanup();
    }
  },
  60_000
);
