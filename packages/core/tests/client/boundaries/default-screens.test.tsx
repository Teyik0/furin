import { expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DefaultErrorFallback } from "../../../src/client/default-screens.tsx";
import { useDomTests } from "../../support/dom.ts";

useDomTests();

const error = { digest: "abc", message: "boom", status: 500 };
const reset = () => undefined;

async function mountInto(parent: HTMLElement) {
  const root = createRoot(parent);
  await act(() => root.render(<DefaultErrorFallback error={error} reset={reset} />));
  return root;
}

test("the built-in error screen inside a layout stays a panel and leaves the page alone", async () => {
  const main = document.createElement("main");
  document.body.append(main);
  const root = await mountInto(main);
  try {
    const screen = main.firstElementChild as HTMLElement;
    expect(getComputedStyle(screen).minHeight).not.toBe(`${window.innerHeight}px`);
    expect(getComputedStyle(document.body).backgroundColor).not.toBe("#000000");
  } finally {
    act(() => root.unmount());
    main.remove();
  }
});

test("the built-in error screen as the whole document body still covers the page", async () => {
  const root = await mountInto(document.body);
  try {
    const screen = document.body.firstElementChild as HTMLElement;
    expect(getComputedStyle(screen).minHeight).toBe(`${window.innerHeight}px`);
    expect(getComputedStyle(document.body).backgroundColor).toBe("#000000");
  } finally {
    act(() => root.unmount());
  }
});
