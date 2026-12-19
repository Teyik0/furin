import type { ServerCodec } from "./load-codec.ts";

/**
 * The server bundle keeps this import external: the build emits the codec next
 * to it. A literal specifier lets `bun build --compile` embed that file.
 */
export function importServerCodec(): Promise<ServerCodec> {
  return import("./server-codec.js");
}
