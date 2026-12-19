import React from "react";
import { isProductionBuild } from "../shared/production-build.ts";
import { markClientModules } from "./client-references.ts";
import { drainFlight } from "./flight-drain.ts";
import { importServerCodec, type ServerCodec } from "./load-codec.ts";
import type { RscRenderOperation } from "./render-error.ts";

const serverCodecPromises = new Map<"development" | "production", Promise<ServerCodec>>();

let activeCodec: ServerCodec | undefined;

/** The codec of the current Flight render: its React implements `cache()`. */
export function getActiveServerCodec(): ServerCodec | undefined {
  return activeCodec;
}

function loadServerCodec(): Promise<ServerCodec> {
  const mode = isProductionBuild() ? "production" : "development";
  const existing = serverCodecPromises.get(mode);
  if (existing !== undefined) {
    return existing;
  }

  const codecPromise = (async () => {
    const codec = await importServerCodec(mode);
    codec.shareHooksDispatcher(
      Reflect.get(React, "__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE")
    );
    return codec;
  })();

  serverCodecPromises.set(mode, codecPromise);
  return codecPromise;
}

export async function encodeFlight(
  model: unknown,
  signal: AbortSignal | undefined,
  operation: RscRenderOperation
): Promise<Uint8Array> {
  const codec = await loadServerCodec();
  activeCodec = codec;
  markClientModules();
  return drainFlight(codec.renderFlight(model, signal), operation);
}
