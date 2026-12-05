import { afterAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// A DOM for this file only: happy-dom replaces fetch, Request and Response,
// which the app.handle() tests of the other files need.
GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// Imported after register(): React DOM reads the DOM globals.
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CityError } = await import("../src/components/city-boundaries");

test("the city error boundary shows the error ID and retries with reset()", async () => {
  const reset = mock(() => undefined);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  await act(() =>
    root.render(
      <CityError
        error={{ digest: "0cdb414c61", message: "Something went wrong", status: 500 }}
        reset={reset}
      />
    )
  );
  expect(container.textContent).toContain("Error ID: 0cdb414c61");

  await act(() => container.querySelector("button")?.click());
  expect(reset).toHaveBeenCalledTimes(1);

  await act(() => root.unmount());
  container.remove();
});
