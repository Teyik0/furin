import { Elysia } from "elysia";
import { serializeQueryHeader } from "../../shared/sync-query.ts";
import { ensureRequestScope } from "../instance.ts";
import { csrfBeforeHandle, type FurinCsrfOptions } from "../security/csrf.ts";
import { isSyncRequest, liveReadIdentity } from "../sync/plugin.ts";
import {
  appendQueryInvalidations,
  isMutationMethod,
  requestInvalidate,
  resolveSyncInvalidations,
} from "../sync/queries.ts";
import {
  appendPendingInvalidationHeader,
  isSuccessfulMutationResponse,
  runInvalidationRules,
} from "./runtime.ts";

type AfterHandleContext = Parameters<typeof isSuccessfulMutationResponse>[0] &
  Parameters<typeof resolveSyncInvalidations>[0] &
  Parameters<typeof liveReadIdentity>[0];

const ownedRequests = new WeakSet<Request>();

export interface FurinInvalidateOptions {
  /** Cross-site request check of the routes below; `false` turns it off. */
  csrf?: FurinCsrfOptions | false;
}

/**
 * The handler's `invalidate()` without Furin Sync: a successful mutation purges the server
 * caches built from its targets and reports them to its caller only; nothing is journaled.
 * Its GETs are public live reads: their identity is their URL, without a session.
 * Cross-site unsafe requests are refused (see `furinCsrf()`).
 */
export function furinInvalidate(options?: FurinInvalidateOptions) {
  // furinSync() checks its own routes with its own options.
  const csrf = csrfBeforeHandle(options?.csrf, (request) => !isSyncRequest(request));
  const plugin = new Elysia({ name: "furin-invalidate" })
    .wrap(
      (fetch) =>
        (request, ...rest) =>
          ensureRequestScope(() => fetch(request, ...rest))
    )
    .derive("global", ({ request }) => ({ invalidate: requestInvalidate(request) }))
    .onAfterHandle("global", async (ctx: AfterHandleContext) => {
      if (!ownedRequests.has(ctx.request) || isSyncRequest(ctx.request)) {
        return;
      }
      const read = liveReadIdentity(ctx);
      if (read !== undefined) {
        ctx.set.headers["x-furin-query"] = serializeQueryHeader(read);
        return;
      }
      if (!(isMutationMethod(ctx.request.method) && isSuccessfulMutationResponse(ctx))) {
        return;
      }
      const rules = resolveSyncInvalidations(ctx);
      appendQueryInvalidations(rules, ctx);
      await runInvalidationRules(rules);
      appendPendingInvalidationHeader(ctx.set);
    });
  return (app: Elysia) =>
    app
      .onTransform(({ request }) => {
        ownedRequests.add(request);
      })
      .onBeforeHandle(csrf)
      .use(plugin);
}
