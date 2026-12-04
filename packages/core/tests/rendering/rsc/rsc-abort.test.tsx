import { expect, test } from "bun:test";
import { createCompositeComponent, renderServerComponent } from "../../../src/rsc.tsx";

process.env.FURIN_RSC_CODEC_PATH = "";

function Hung(): Promise<never> {
  return new Promise(() => undefined);
}

test("renderServerComponent stops when its signal aborts", async () => {
  const controller = new AbortController();
  const render = renderServerComponent(<Hung />, { signal: controller.signal });
  controller.abort(new Error("client went away"));

  await expect(render).rejects.toThrow("client went away");
});

test("createCompositeComponent stops when its signal aborts", async () => {
  const render = createCompositeComponent(() => <Hung />, {
    signal: AbortSignal.timeout(50),
  });

  await expect(render).rejects.toThrow("timed out");
});
