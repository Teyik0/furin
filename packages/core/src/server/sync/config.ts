import type { Context } from "elysia";
import { currentInstance } from "../instance.ts";
import type { SyncRuntimeOptions } from "./adapter.ts";

export const SYNC_DEFAULT_PATH = "/_furin/sync";

export interface FurinSyncOptions extends SyncRuntimeOptions {
  /** Optional application-owned validity of an authenticated event connection. */
  connection?: (
    context: Context
  ) => SyncConnectionLease | undefined | Promise<SyncConnectionLease | undefined>;
  path?: string;
}

export interface SyncConnectionLease {
  release: () => void;
  signal: AbortSignal;
}

/**
 * Sync served by a separate API (`furinSyncStream(sync)`): this app holds no adapter.
 * `remote` is the API's sync base URL, absolute or from this app's origin
 * (`"/api/_furin/sync"` through a same-origin proxy). Browsers open
 * `<remote>/events` over SSE, or poll `<remote>/changes` every `interval` ms.
 *
 * @experimental The option and its protocol may change in a minor release.
 */
export type FurinRemoteSyncOptions =
  | { remote: string; transport?: "sse" }
  | { remote: string; transport: "poll"; interval: number };

export type FurinSyncOption = FurinSyncOptions | FurinRemoteSyncOptions | false;

/** What the browser runtime opens for a remote Sync. */
export type RemoteSyncEndpoint =
  | { transport: "sse"; url: string }
  | { interval: number; transport: "poll"; url: string };

const MIN_POLL_INTERVAL_MS = 1000;
const TRAILING_SLASHES = /\/+$/;
const QUERY_OR_FRAGMENT = /[?#]/;

export function isRemoteSync(
  sync: FurinSyncOptions | FurinRemoteSyncOptions
): sync is FurinRemoteSyncOptions {
  return "remote" in sync;
}

export function resolveRemoteSync(sync: FurinRemoteSyncOptions): RemoteSyncEndpoint {
  const { remote } = sync;
  const absolute = URL.canParse(remote) && ["http:", "https:"].includes(new URL(remote).protocol);
  const relative = remote.startsWith("/") && !remote.startsWith("//");
  // Endpoints are appended to the path: a query or fragment would swallow them.
  if (!(absolute || relative) || QUERY_OR_FRAGMENT.test(remote)) {
    throw new Error(
      `[furin] sync.remote must be an http(s) URL or a path from the app origin, without query or fragment, received ${JSON.stringify(remote)}.`
    );
  }
  const url = remote.replace(TRAILING_SLASHES, "");
  if (sync.transport !== "poll") {
    return { transport: "sse", url };
  }
  if (!Number.isFinite(sync.interval) || sync.interval < MIN_POLL_INTERVAL_MS) {
    throw new Error(
      `[furin] sync.interval must be at least ${MIN_POLL_INTERVAL_MS} ms, received ${sync.interval}.`
    );
  }
  return { interval: sync.interval, transport: "poll", url };
}

export function resolveSyncPath(sync: FurinSyncOption | undefined): string | undefined {
  if (!sync || isRemoteSync(sync)) {
    return;
  }
  return sync.path ?? SYNC_DEFAULT_PATH;
}

/**
 * Sync location injected into rendered HTML for the current request: the
 * logical (unprefixed) path of a local runtime, to which the client prepends
 * its basePath, or the remote API's base URL, used as is.
 */
export function getSyncClientConfig(): { path: string } | { url: string } | undefined {
  const { syncPath, syncUrl } = currentInstance();
  if (syncUrl !== undefined) {
    return { url: syncUrl };
  }
  return syncPath === undefined ? undefined : { path: syncPath };
}

export function syncRuntimeOptions(sync: FurinSyncOptions): SyncRuntimeOptions {
  // Preserve the identity shared by mutation and transport plugins.
  return sync;
}
