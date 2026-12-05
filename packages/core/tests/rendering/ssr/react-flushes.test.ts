import { expect, test } from "bun:test";
import { reactFlushes } from "../../../src/server/render/ssr-transport.ts";

test("chunks React writes in one task are read as one flush, so nothing lands inside a tag", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // One flush, split inside an attribute like React's 2-4 KiB views can.
      controller.enqueue(encoder.encode('<p class="lo'));
      controller.enqueue(encoder.encode('w">Saffron</p>'));
      setTimeout(() => {
        controller.enqueue(encoder.encode("<p>Cumin</p>"));
        controller.close();
      }, 20);
    },
  });

  const decoder = new TextDecoder();
  const flushes: string[] = [];
  for await (const flush of reactFlushes(stream.getReader())) {
    flushes.push(decoder.decode(flush));
  }

  expect(flushes).toEqual(['<p class="low">Saffron</p>', "<p>Cumin</p>"]);
});
