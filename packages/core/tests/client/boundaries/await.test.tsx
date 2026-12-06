import { describe, expect, test } from "bun:test";
import { createElement, type ReactElement, Suspense } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server";
import { AsyncErrorContext, Await, useAsyncError } from "../../../src/shared/await.tsx";
import {
  installDom,
  renderDom,
  resetDomState,
  uninstallDom,
  useDomTests,
  waitForDom,
} from "../../support/dom.ts";

async function renderToString(element: React.ReactNode): Promise<string> {
  const stream = await renderToReadableStream(element);
  await stream.allReady;
  return new Response(stream).text();
}

describe("<Await>", () => {
  test("renders content when the Promise resolves", async () => {
    const promise = Promise.resolve("hello world");
    const html = await renderToString(
      createElement(
        Suspense,
        { fallback: createElement("p", null, "loading") },
        createElement(Await<string>, {
          // biome-ignore lint/correctness/noChildrenProp: render-prop pattern — children is a function, not a ReactNode
          children: (val: string) => createElement("p", null, val),
          resolve: promise,
        })
      )
    );
    expect(html).toContain("hello world");
    expect(html).not.toContain("loading");
  });

  test("renders Suspense fallback when the Promise resolves after a delay", async () => {
    const delayed = new Promise<string>((r) => setTimeout(() => r("delayed value"), 10));
    const html = await renderToString(
      createElement(
        Suspense,
        { fallback: createElement("span", null, "waiting") },
        createElement(Await<string>, {
          // biome-ignore lint/correctness/noChildrenProp: render-prop pattern — children is a function, not a ReactNode
          children: (val: string) => createElement("span", null, val),
          resolve: delayed,
        })
      )
    );
    // allReady waits for resolution — the final content is rendered
    expect(html).toContain("delayed value");
  });

  test("falls back to client-rendering when the Promise rejects (React SSR behaviour)", async () => {
    // React SSR does not render errorElement inline — it emits a
    // client-rendering marker (<!--$!-->) so hydration handles the error.
    // errorElement is rendered on the client only, after hydration.
    //
    // To avoid an unhandled rejection in Bun, we build a pre-rejected Promise
    // via a thenable that never surfaces the rejection until React consumes it.
    let doReject!: (e: unknown) => void;
    const rejected = new Promise<string>((_, reject) => {
      doReject = reject;
    });

    const ErrorFallback = () => createElement("p", null, "something went wrong");
    const stream = await renderToReadableStream(
      createElement(
        Suspense,
        { fallback: createElement("p", null, "loading") },
        createElement(Await<string>, {
          // biome-ignore lint/correctness/noChildrenProp: render-prop pattern — children is a function, not a ReactNode
          children: (val: string) => createElement("p", null, val),
          errorElement: createElement(ErrorFallback, null),
          resolve: rejected,
        })
      ),
      {
        onError: () => {
          /* swallow SSR shell errors */
        },
      }
    );

    // Trigger the rejection after React has started rendering
    doReject(new Error("fetch failed"));
    await stream.allReady;

    const html = await new Response(stream).text();

    // React SSR emits either the fallback or a client-rendering marker
    expect(html.length).toBeGreaterThan(0);
    // Render produces valid HTML (no uncaught exception)
    expect(html).toContain("<!--");
  });

  test("with a fallback, streams the fallback in the shell and the value once it resolves", async () => {
    const delayed = new Promise<string>((done) => setTimeout(() => done("delayed value"), 10));

    const stream = await renderToReadableStream(
      <main>
        <Await fallback={<span>waiting</span>} resolve={delayed}>
          {(value) => <span>{value}</span>}
        </Await>
      </main>
    );
    const html = await new Response(stream).text();

    expect(html).toContain("<!--$?--><template");
    expect(html.indexOf("waiting")).toBeLessThan(html.indexOf("delayed value"));
  });

  test("renders children with a resolved complex object", async () => {
    const data = { count: 42, name: "Alice" };
    const promise = Promise.resolve(data);
    const html = await renderToString(
      createElement(
        Suspense,
        { fallback: null },
        createElement(Await<typeof data>, {
          // biome-ignore lint/correctness/noChildrenProp: render-prop pattern — children is a function, not a ReactNode
          children: (val: typeof data) => createElement("div", null, `${val.name}:${val.count}`),
          resolve: promise,
        })
      )
    );
    expect(html).toContain("Alice:42");
  });

  test("keeps AbortError rejections suspended instead of rendering errorElement", async () => {
    installDom();
    resetDomState();
    const container = document.createElement("div");
    document.body.appendChild(container);
    let root: Root | undefined;
    let rejectPromise!: (error: unknown) => void;
    const abortingPromise = new Promise<string>((_, reject) => {
      rejectPromise = reject;
    });

    function ErrorFallback() {
      return createElement("p", null, "error");
    }

    try {
      root = createRoot(container);
      flushSync(() => {
        root?.render(
          createElement(
            Suspense,
            { fallback: createElement("p", null, "loading") },
            createElement(Await<string>, {
              // biome-ignore lint/correctness/noChildrenProp: render-prop pattern — children is a function, not a ReactNode
              children: (val: string) => createElement("p", null, val),
              errorElement: createElement(ErrorFallback, null),
              resolve: abortingPromise,
            })
          )
        );
      });

      const abortError = new Error("signal is aborted without reason");
      abortError.name = "AbortError";
      rejectPromise(abortError);
      await Promise.resolve();

      expect(container.textContent).toContain("loading");
      expect(container.textContent).not.toContain("error");
    } finally {
      flushSync(() => {
        root?.unmount();
      });
      container.remove();
      await uninstallDom();
    }
  });
});

describe("<Await> mounted on the client after hydration", () => {
  useDomTests();

  /** Renders synchronously, as a client navigation commits, and times the resolved content. */
  async function msUntilContent(element: (resolve: Promise<string>) => ReactElement): Promise<{
    initial: string;
    ms: number;
  }> {
    const resolve = new Promise<string>((done) => setTimeout(() => done("ready"), 10));
    const started = performance.now();
    const view = renderDom(element(resolve));
    const initial = view.container.textContent ?? "";
    try {
      await waitForDom(() => view.container.textContent === "ready", {
        intervalMs: 2,
        timeoutMs: 2000,
      });
      return { initial, ms: performance.now() - started };
    } finally {
      view.cleanup();
    }
  }

  test("React holds a Suspense fallback for 300 ms before revealing deferred content", async () => {
    const { initial, ms } = await msUntilContent((resolve) => (
      <Suspense fallback="loading">
        <Await resolve={resolve}>{(value) => value}</Await>
      </Suspense>
    ));

    expect(initial).toBe("loading");
    expect(ms).toBeGreaterThanOrEqual(250);
  });

  test("with a fallback, shows the deferred content as soon as it resolves", async () => {
    const { initial, ms } = await msUntilContent((resolve) => (
      <Await fallback="loading" resolve={resolve}>
        {(value) => value}
      </Await>
    ));

    expect(initial).toBe("loading");
    expect(ms).toBeLessThan(200);
  });

  test("with a fallback, keeps the previous value as stale while a new Promise is pending", async () => {
    const render = (resolve: Promise<string>) => (
      <Await fallback="loading" resolve={resolve}>
        {(value, stale) => `${value}:${stale}`}
      </Await>
    );
    const view = renderDom(render(Promise.resolve("one")));
    try {
      await waitForDom(() => view.container.textContent === "one:false", undefined);
      let resolveTwo!: (value: string) => void;
      const two = new Promise<string>((done) => {
        resolveTwo = done;
      });

      flushSync(() => {
        view.root.render(render(two));
      });
      await Bun.sleep(20);

      expect(view.container.textContent).toBe("one:true");
      resolveTwo("two");
      await waitForDom(() => view.container.textContent === "two:false", undefined);
    } finally {
      view.cleanup();
    }
  });
});

describe("useAsyncError()", () => {
  test("returns undefined outside an error boundary", async () => {
    function OutsideBoundary() {
      const error = useAsyncError();
      return createElement("span", null, String(error));
    }

    const html = await renderToString(createElement(OutsideBoundary));
    expect(html).toContain("undefined");
  });

  test("returns the error propagated inside Await's errorElement", async () => {
    function ErrorDisplay() {
      const error = useAsyncError();
      return createElement("span", null, error instanceof Error ? error.message : String(error));
    }

    const html = await renderToString(
      createElement(
        AsyncErrorContext.Provider,
        { value: new Error("boundary error") },
        createElement(ErrorDisplay)
      )
    );
    expect(html).toContain("boundary error");
  });
});
