import { createElement, type ReactNode } from "react";
import {
  type DocumentAssets,
  DocumentProvider,
  type DocumentState,
} from "../../client/document.tsx";
import { QueryStoreContext } from "../../client/query.tsx";
import type { QueryStore } from "../../client/query-store.ts";
import type { HeadOptions } from "../../client.ts";
import { isJsonObject } from "../../shared/compact-json.ts";
import { serializeRouteFrames } from "../../shared/route-frame.ts";
import { currentInstance } from "../instance.ts";
import { getSyncClientConfig } from "../sync/config.ts";
import { safeJson } from "./shell.ts";

export function withDocumentState(
  element: ReactNode,
  assets: DocumentAssets,
  head: HeadOptions | undefined,
  data: object | undefined,
  queries: QueryStore,
  nonce?: string,
  jsonCompatible?: boolean
): ReactNode {
  const syncConfig = getSyncClientConfig();
  const browserEventsClientPath = `${currentInstance().prefix}/_furin/events/client.js`;
  const resolvedAssets =
    syncConfig === undefined || assets.frameworkModules.includes(browserEventsClientPath)
      ? assets
      : {
          ...assets,
          frameworkModules: [browserEventsClientPath, ...assets.frameworkModules],
        };
  const routeFrames =
    data !== undefined && !(jsonCompatible ?? isJsonObject(data))
      ? serializeRouteFrames(data, undefined)
      : undefined;
  const state: DocumentState = {
    assets: resolvedAssets,
    dataJson: data === undefined || routeFrames !== undefined ? undefined : safeJson(data),
    head,
    nonce,
    routeFrames,
    syncJson: syncConfig === undefined ? undefined : safeJson(syncConfig),
  };
  return createElement(
    DocumentProvider,
    { value: state },
    createElement(QueryStoreContext.Provider, { value: queries }, element)
  );
}
