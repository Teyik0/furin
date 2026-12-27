import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createTmpApp, type TmpApp, writeAppFile } from "../support/app-fixtures.ts";
import { getFreePort } from "../support/hmr.ts";
import { waitForHttp } from "../support/http.ts";
import { runCli, startProcess } from "../support/process.ts";

// What a visitor keeps across navigations: scroll, focus and unsaved input. Only a
// real browser lays pages out, reloads them and moves focus to a fragment.

const describeBrowser = process.env.FURIN_WEBVIEW_TESTS === "1" ? describe : describe.skip;

describeBrowser("document state", () => {
  let app: TmpApp;
  let origin: string;
  let server: ReturnType<typeof startProcess>;
  let view: InstanceType<typeof Bun.WebView>;

  /** Waits in the page for `condition`, a JavaScript expression. */
  const until = (condition: string): Promise<unknown> =>
    view.evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = setInterval(() => {
        if (${condition}) { clearInterval(poll); resolve(true); }
        else if (Date.now() > deadline) { clearInterval(poll); reject(new Error(${JSON.stringify(condition)})); }
      }, 20);
    })`);
  const open = async (path: string): Promise<void> => {
    await view.navigate("about:blank");
    await view.navigate(origin + path);
    await until("document.documentElement.dataset.ready === 'true'");
    await view.evaluate("window.sameDocument = true");
  };

  beforeAll(async () => {
    app = createTmpApp("cli-app");
    writeAppFile(
      app.path,
      "src/pages/__root.tsx",
      `import { defineRootRoute, HeadContent, Scripts } from "@teyik0/furin";
import { Link } from "@teyik0/furin/link";
import { useEffect } from "react";
function Nav() {
  useEffect(() => { document.documentElement.dataset.ready = "true"; }, []);
  return (
    <nav style={{ position: "fixed", top: 0 }}>
      <a href="#main" id="skip">Skip to content</a>
      <Link id="slow" preload={false} to="/slow">Slow</Link>
      <button id="mutate" onClick={() => fetch("/api/mutate", { method: "POST" })} type="button">Save</button>
    </nav>
  );
}
export const route = defineRootRoute().config({ mode: "ssr" }).layout(({ children }) => (
  <html lang="en"><head><HeadContent /></head><body><Nav />{children}<Scripts /></body></html>
));
`
    );
    writeAppFile(
      app.path,
      "src/pages/index.tsx",
      `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/").config({ mode: "ssr" }).page(() => (
  <div data-page="home">
    <input id="outside" style={{ marginTop: 3000 }} />
    <main id="main" style={{ height: 6000 }}><input id="inside" /></main>
  </div>
));
`
    );
    writeAppFile(
      app.path,
      "src/pages/slow.tsx",
      `import { defineRoute } from "@teyik0/furin";
export const route = defineRoute("/slow").config({ mode: "ssr" })
  .loader(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); return {}; })
  .pending(() => <p id="pending">Loading</p>, { ms: 50 })
  .page(() => <main data-page="slow">Slow</main>);
`
    );
    writeAppFile(
      app.path,
      "src/server.ts",
      `import { furin, furinInvalidate, revalidatePath } from "@teyik0/furin";
import { Elysia } from "elysia";
export default new Elysia()
  .use(await furin({ pagesDir: "./src/pages", style: "tanstack" }))
  .use(furinInvalidate())
  .post("/api/mutate", async () => { await revalidatePath("/"); return "saved"; });
`
    );
    const build = await runCli(["build", "--target", "bun"], { cwd: app.path });
    expect(build.exitCode, build.stderr + build.stdout).toBe(0);
    const port = await getFreePort();
    origin = `http://127.0.0.1:${port}`;
    server = startProcess([process.execPath, ".furin/build/bun/server.js"], {
      cwd: app.path,
      env: { NODE_ENV: "production", PORT: String(port) },
    });
    await waitForHttp(origin, { timeoutMs: 15_000 });
    view = new Bun.WebView({ backend: { type: "chrome", url: false } });
  }, 60_000);

  afterAll(async () => {
    view?.close();
    server?.kill("SIGKILL");
    await server?.exitCode;
    app.cleanup();
  });

  test("a browser reload keeps the scroll position", async () => {
    await open("/");
    await view.evaluate("window.scrollTo(0, 2000)");
    await view.reload();
    await until(
      "window.sameDocument === undefined && document.documentElement.dataset.ready === 'true'"
    );
    await until("window.scrollY === 2000");
  });

  test("Back restores the scroll position of a page left through a pending screen", async () => {
    await open("/");
    await view.evaluate("window.scrollTo(0, 2000)");
    await view.evaluate("document.querySelector('#slow').click()");
    await until("document.querySelector('#pending')");
    await until("document.querySelector('[data-page=slow]')");
    await view.evaluate("history.back()");
    await until("document.querySelector('[data-page=home]')");
    await until("window.scrollY === 2000");
  });

  test("a skip link moves focus, and Back returns to where it was followed", async () => {
    await open("/");
    await view.evaluate("window.scrollTo(0, 1000)");
    await view.click("#skip");
    await until("document.querySelector(':target')?.id === 'main'");
    expect(await view.evaluate("location.hash")).toBe("#main");
    expect(await view.evaluate("window.scrollY")).toBeGreaterThan(2000);
    await view.press("Tab");
    await until("document.activeElement?.id === 'inside'");

    await view.evaluate("history.back()");
    await until("window.scrollY === 1000");
    expect(await view.evaluate("location.hash")).toBe("");
    expect(await view.evaluate("window.sameDocument")).toBe(true);
  });

  test("an automatic refresh that fails keeps the page and its unsaved input", async () => {
    await open("/");
    await view.evaluate(`(() => {
      document.querySelector("#inside").value = "unsaved";
      const { fetch } = window;
      window.refreshes = 0;
      window.fetch = (input, init) => {
        if (String(input).includes("_furin=data")) {
          window.refreshes += 1;
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        return fetch(input, init);
      };
    })()`);
    await view.click("#mutate");
    await until("window.refreshes === 1");
    await Bun.sleep(500);
    expect(await view.evaluate("window.sameDocument")).toBe(true);
    expect(await view.evaluate("document.querySelector('#inside').value")).toBe("unsaved");
  });
});
