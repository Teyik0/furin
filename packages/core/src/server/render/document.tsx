import { createElement, type ReactNode } from "react";
import {
  type DocumentAssets,
  DocumentProvider,
  type DocumentState,
} from "../../client/document.tsx";
import { QueryStoreContext } from "../../client/query.tsx";
import { QueryStore } from "../../client/query-store.ts";
import type { HeadOptions } from "../../client.ts";
import { isJsonObject } from "../../shared/compact-json.ts";
import { serializeRouteFrames } from "../../shared/route-frame.ts";
import type { QuerySeed } from "../../shared/sync-query.ts";
import { currentInstance } from "../instance.ts";
import { getSyncClientConfig } from "../sync/config.ts";
import { SYNC_CURSOR_KEY } from "../sync/query-context.ts";
import { safeJson } from "./shell.ts";

export function withDocumentState(
  element: ReactNode,
  assets: DocumentAssets,
  head: HeadOptions | undefined,
  data: object | undefined,
  nonce?: string,
  jsonCompatible?: boolean,
  streamed?: boolean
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
  // A `streamed` payload follows the entry script: `<Scripts />` leaves it out.
  const embedded = streamed ? undefined : data;
  const routeFrames =
    embedded !== undefined && !(jsonCompatible ?? isJsonObject(embedded))
      ? serializeRouteFrames(embedded, undefined)
      : undefined;
  const state: DocumentState = {
    assets: resolvedAssets,
    dataJson: embedded === undefined || routeFrames !== undefined ? undefined : safeJson(embedded),
    head,
    nonce,
    routeFrames,
    syncJson:
      syncConfig === undefined
        ? undefined
        : safeJson({
            ...syncConfig,
            cursor: (data as { [SYNC_CURSOR_KEY]?: string } | undefined)?.[SYNC_CURSOR_KEY],
          }),
  };
  const queries = new QueryStore(undefined);
  queries.hydrate((data as { __furinQueries?: QuerySeed[] } | undefined)?.__furinQueries ?? []);
  return createElement(
    DocumentProvider,
    { value: state },
    createElement(QueryStoreContext.Provider, { value: queries }, element)
  );
}
