import { expect, test } from "bun:test";
import { setClientCodecLoader } from "../../../src/rsc/client-codec.ts";
import {
  createCompositeComponent,
  getRscSourceState,
  restoreRscSource,
} from "../../../src/rsc.tsx";

process.env.FURIN_RSC_CODEC_PATH = "";

let decodes = 0;
setClientCodecLoader(() => {
  decodes += 1;
  return import("react-server-dom-webpack/client.edge");
});

test("a composite decodes its Flight payload only when something renders it", async () => {
  const src = await createCompositeComponent(() => <p>server</p>);
  const restored = restoreRscSource("composite", getRscSourceState(src)?.bytes ?? new Uint8Array());

  expect(decodes).toBe(0);

  const tree = getRscSourceState(restored)?.tree;
  expect(getRscSourceState(restored)?.tree).toBe(tree);
  expect(await tree).toMatchObject({ props: { children: "server" }, type: "p" });
  expect(decodes).toBe(1);
});
