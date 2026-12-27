import { type Context, Elysia, ElysiaStatus } from "elysia";
import {
  type QueryIdentity,
  type QueryReadIdentity,
  queryTags,
  serializeQueryHeader,
} from "../../shared/sync-query.ts";
import {
  appendPendingInvalidationHeader,
  isSuccessfulMutationResponse,
  runInvalidationRules,
} from "../auto-invalidate/runtime.ts";
import { peekPendingInvalidations } from "../cache/invalidation.ts";
import { getLogger } from "../context-logger.ts";
import { ensureRequestScope } from "../instance.ts";
import { IS_DEV } from "../runtime-env.ts";
import { csrfBeforeHandle } from "../security/csrf.ts";
import type {
  MutationLease,
  StoredResponse,
  SyncAdapter,
  SyncInvalidation,
  SyncMutation,
  SyncRuntimeOptions,
  SyncTransaction,
  TransactionalSyncAdapter,
} from "./adapter.ts";
import {
  conflictResponse,
  encodeResponse,
  executeAtomicMutation,
  normalizedInvalidations,
  pendingPathInvalidations,
} from "./atomic.ts";
import { verifiedSyncPrincipal } from "./connection.ts";
import { MutationLeaseLost } from "./execution-error.ts";
import { createMutationFingerprint } from "./fingerprint.ts";
import { installMutationHandlers, prepareMutationHandler } from "./mutation-handler.ts";
import { principalHash, queryToken } from "./principal-journal.ts";
import {
  appendQueryInvalidations,
  isInternalRead,
  isMutationMethod,
  requestInvalidate,
  resolveSyncInvalidations,
  sealInvalidations,
  urlIdentity,
} from "./queries.ts";
import {
  effectiveResponseHeaders,
  markStoredValue,
  mergeStoredResponseHeaders,
  replayedValue,
  replayResponse,
  restoreHeaders,
  type StoreResponseResult,
  storeResponse,
  storeResponseSync,
  unreplayableResponse,
} from "./response.ts";
import { prepareSyncRuntime, publishCursor, resolveSyncRuntime } from "./runtime.ts";
import { bindSyncValidation, syncValidationApp } from "./validation.ts";

interface ActiveMutation {
  lease: MutationLease;
  renewal: ReturnType<typeof setTimeout> | undefined;
}

interface MutationContext {
  body?: unknown;
  headers: {
    "idempotency-key"?: string | undefined;
  };
  request: Request;
}

type TransportHook<TContext> = (context: TContext) => Promise<void>;

type CompletionContext = MutationContext & Parameters<typeof isSuccessfulMutationResponse>[0];

const nonIdempotent = new WeakSet<Request>();
const activeMutations = new WeakMap<Request, ActiveMutation>();
const atomicCalls = new WeakSet<Request>();
const atomicResponses = new WeakMap<Request, { response: StoredResponse; value: unknown }>();
interface SyncOwner {
  id: number;
  mutationFor: (context: MutationContext & Pick<Context, "set">) => unknown;
}
const syncOwners = new WeakMap<SyncRuntimeOptions<SyncAdapter>, SyncOwner>();
const requestOwners = new WeakMap<Request, SyncOwner>();
let ownerId = 0;

function hideTransportResponse<TContext>(
  hook: (context: TContext) => Promise<Response | undefined>
): TransportHook<TContext> {
  // Sync responses short-circuit Elysia at runtime; they are not route success payloads for Eden.
  return hook as TransportHook<TContext>;
}

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

function invalidIdempotencyKeyResponse(): Response {
  return Response.json(
    {
      code: "FURIN_INVALID_IDEMPOTENCY_KEY",
      detail: `Idempotency-Key must be 1-${MAX_IDEMPOTENCY_KEY_LENGTH} printable ASCII characters.`,
      status: 400,
      title: "Bad Request",
      type: "about:blank",
    },
    { headers: { "content-type": "application/problem+json" }, status: 400 }
  );
}

function getIdempotencyKey(ctx: MutationContext): string | undefined {
  const fromCtxHeaders = ctx.headers["idempotency-key"];
  if (typeof fromCtxHeaders === "string" && fromCtxHeaders.length > 0) {
    return fromCtxHeaders;
  }
  const fromRequest = ctx.request.headers.get("Idempotency-Key");
  return fromRequest || undefined;
}

function supportsReplayBody(request: Request): boolean {
  const contentType = request.headers.get("content-type")?.toLowerCase();
  const mediaType = contentType?.split(";", 1)[0]?.trim();
  return (
    contentType === undefined ||
    mediaType === "application/json" ||
    (mediaType?.startsWith("application/") === true && mediaType.endsWith("+json")) ||
    contentType.startsWith("application/x-www-form-urlencoded") ||
    contentType.startsWith("text/")
  );
}

function leaseLostResponse(): Response {
  return Response.json(
    {
      code: "FURIN_SYNC_LEASE_LOST",
      message: "The mutation lease was lost before its response could be committed.",
    },
    { status: 503 }
  );
}

/** `idempotent: false`: no Idempotency-Key, replay or `mutation()`; invalidations still apply. */
function idempotentRouteMacro(_idempotent: false) {
  return {
    transform({ request }: Pick<Context, "request">) {
      nonIdempotent.add(request);
    },
  };
}

function createSyncPlugin<Adapter extends SyncAdapter>(
  options: SyncRuntimeOptions<Adapter>,
  owner: SyncOwner
) {
  // furinSync() belongs to no Furin runtime: it follows the default mode.
  const development = IS_DEV;
  prepareSyncRuntime(options, development);
  const runtime = () => resolveSyncRuntime(options, development);

  function mutationFor(ctx: MutationContext & Pick<Context, "set">): SyncMutation<Adapter> {
    const mutation = async (callback: (tx: SyncTransaction<Adapter>) => unknown) => {
      const resolved = runtime();
      const transactional =
        "executeMutation" in resolved.adapter
          ? (resolved.adapter as TransactionalSyncAdapter<
              SyncTransaction<Adapter>,
              "async" | "sync"
            >)
          : undefined;
      const active = activeMutations.get(ctx.request);
      if (!(transactional && active)) {
        throw new Error(
          "[furin] mutation() requires a transactional sync adapter and an enabled mutation route."
        );
      }
      if (atomicCalls.has(ctx.request)) {
        throw new Error("[furin] Call mutation() once and return its result from the handler.");
      }
      atomicCalls.add(ctx.request);
      // The transaction locks the reservation until commit: renewing from another connection
      // would only wait on that lock, holding a pool connection.
      clearTimeout(active.renewal);
      try {
        return await executeAtomicMutation(
          {
            adapter: transactional,
            app: syncValidationApp(ctx as Context),
            context: ctx as Context,
            lease: active.lease,
            runtime: resolved,
            onCommit: (result) => atomicResponses.set(ctx.request, result),
          },
          callback
        );
      } finally {
        sealInvalidations(ctx.request);
        if (atomicResponses.has(ctx.request)) {
          releaseMutation(ctx.request);
        } else {
          await abortMutation(ctx.request).catch(() => undefined);
        }
        atomicCalls.delete(ctx.request);
      }
    };
    return mutation as SyncMutation<Adapter>;
  }

  /** The answer of a completed mutation, as its handler returned it when that is possible. */
  async function replayMutation(
    ctx: MutationContext & Pick<Context, "set">,
    stored: StoredResponse
  ): Promise<unknown> {
    const replayed = replayedValue(stored);
    if (replayed === undefined) {
      return replayResponse(stored);
    }
    const { value } = replayed;
    ctx.set.status = stored.status;
    try {
      const encoded = await encodeResponse(
        syncValidationApp(ctx as Context),
        ctx as Context,
        value,
        "async"
      );
      const again = storeResponseSync(encoded, ctx.set);
      if (!Buffer.from(again.response.body).equals(stored.body)) {
        return replayResponse(stored);
      }
    } catch {
      // The schema encodes: `t.Date()` does not take the string it made.
      return replayResponse(stored);
    }
    restoreHeaders(stored, ctx.set);
    return value;
  }

  /** Takes the lease of a mutation, or returns the answer that stands for running it. */
  async function beginMutation(
    ctx: MutationContext & Pick<Context, "set">
  ): Promise<{ answer: unknown } | undefined> {
    // Without a client key the mutation still runs and syncs; it is just not deduplicated.
    const idempotencyKey = getIdempotencyKey(ctx) ?? crypto.randomUUID();
    if (
      idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH ||
      !PRINTABLE_ASCII.test(idempotencyKey)
    ) {
      return { answer: invalidIdempotencyKeyResponse() };
    }
    if (!supportsReplayBody(ctx.request)) {
      const answer = Response.json(
        {
          code: "FURIN_UNSUPPORTED_SYNC_BODY",
          message: "This request body cannot be replayed. Set idempotent: false on the route.",
        },
        { status: 415 }
      );
      return { answer };
    }

    const url = new URL(ctx.request.url);
    const principal = await options.principal(ctx as Context);
    if (principal.length === 0) {
      throw new Error("[furin] Sync principal must not be empty.");
    }
    const key = `${ctx.request.method}:${url.pathname}:${idempotencyKey}`;
    const fingerprint = createMutationFingerprint({ body: ctx.body, request: ctx.request });
    const result = await runtime().adapter.beginMutation({ fingerprint, key, principal });
    if (result.kind === "replay") {
      return { answer: await replayMutation(ctx, result.response) };
    }
    if (result.kind === "conflict") {
      return { answer: conflictResponse(result.reason) };
    }
    const active: ActiveMutation = { lease: result.lease, renewal: undefined };
    const renewAfter = Math.max(1000, Math.floor(result.lease.leaseMs / 3));
    const scheduleRenewal = () => {
      active.renewal = setTimeout(async () => {
        // A hung renewal must not stop the next one; a transaction owning the lease stops both.
        if (activeMutations.get(ctx.request) === active && !atomicCalls.has(ctx.request)) {
          scheduleRenewal();
        }
        await runtime()
          .adapter.renewMutation(result.lease)
          .catch(() => undefined);
      }, renewAfter);
      active.renewal.unref?.();
    };
    activeMutations.set(ctx.request, active);
    scheduleRenewal();
  }

  function releaseMutation(request: Request): ActiveMutation | undefined {
    const active = activeMutations.get(request);
    activeMutations.delete(request);
    if (active?.renewal) {
      clearTimeout(active.renewal);
    }
    return active;
  }

  async function abortMutation(request: Request): Promise<void> {
    const active = releaseMutation(request);
    if (active) {
      await runtime().adapter.abortMutation(active.lease);
    }
  }

  /** Purges caches, reports the invalidations to the caller and returns them for the journal. */
  async function applyInvalidations(ctx: CompletionContext): Promise<SyncInvalidation[]> {
    const manualPending = peekPendingInvalidations();
    const invalidate = resolveSyncInvalidations(ctx as Context);
    appendQueryInvalidations(invalidate, ctx);
    try {
      await runInvalidationRules(invalidate);
    } catch {
      getLogger().warn("Sync cache invalidation failed after mutation; preserving its result");
    }
    appendPendingInvalidationHeader(ctx.set);
    ctx.set.headers["x-furin-sync"] = "1";
    const semanticInvalidations = normalizedInvalidations(invalidate);
    return [
      ...semanticInvalidations,
      ...pendingPathInvalidations(manualPending).filter(
        (manual) =>
          !semanticInvalidations.some(
            (semantic) =>
              semantic.kind === "path" &&
              semantic.path === manual.path &&
              semantic.type === manual.type
          )
      ),
    ];
  }

  /** The response a replay returns: the one Elysia sends, never fields its schema strips. */
  async function storeMutationResponse(
    ctx: MutationContext & Pick<Context, "set">,
    value: unknown
  ): Promise<StoreResponseResult> {
    let encoded: unknown;
    try {
      encoded = await encodeResponse(
        syncValidationApp(ctx as Context),
        ctx as Context,
        value,
        "async"
      );
    } catch {
      // The mutation ran. Its schema may describe what an application hook makes of this
      // value, so Elysia decides this response; only the replay is refused.
      return { kind: "invalid", response: unreplayableResponse() };
    }
    return storeResponse(encoded, ctx.set);
  }

  async function persistMutation(
    ctx: CompletionContext,
    active: ActiveMutation
  ): Promise<Response | undefined> {
    const result = await storeMutationResponse(ctx, ctx.responseValue);
    const invalidations = await applyInvalidations(ctx);
    const merged = mergeStoredResponseHeaders(
      result.response,
      result.kind === "stored"
        ? effectiveResponseHeaders(ctx.responseValue, ctx.set)
        : ctx.set.headers
    );
    const response = result.kind === "stored" ? markStoredValue(merged, ctx.responseValue) : merged;
    const completion = await runtime().adapter.completeMutation({
      invalidations,
      lease: active.lease,
      response,
    });
    if (completion.kind === "lost") {
      return leaseLostResponse();
    }
    if (completion.cursor !== undefined) {
      publishCursor(runtime(), completion.cursor);
    }
    if (result.kind === "unreplayable") {
      return replayResponse(response);
    }
  }

  /** A non-idempotent mutation already ran: a journal failure must not turn it into an error. */
  async function journalMutation(ctx: CompletionContext): Promise<undefined> {
    if (!(isMutationMethod(ctx.request.method) && isSuccessfulMutationResponse(ctx))) {
      return;
    }
    const invalidations = await applyInvalidations(ctx);
    try {
      publishCursor(runtime(), await runtime().adapter.appendInvalidations(invalidations));
    } catch {
      getLogger().warn("Sync journal append failed after a non-idempotent mutation");
    }
  }

  async function finishMutation(ctx: CompletionContext): Promise<Response | undefined> {
    const atomic = atomicResponses.get(ctx.request);
    atomicResponses.delete(ctx.request);
    atomicCalls.delete(ctx.request);
    if (atomic && ctx.responseValue === atomic.value) {
      if (atomic.value instanceof Response) {
        return atomic.value;
      }
      if (atomic.value instanceof ElysiaStatus) {
        ctx.set.status = atomic.value.status;
        Object.assign(ctx.set.headers, atomic.value.headers);
      }
      return replayResponse(atomic.response);
    }
    const active = activeMutations.get(ctx.request);
    if (!active) {
      return;
    }
    if (!isSuccessfulMutationResponse(ctx)) {
      await abortMutation(ctx.request);
      return;
    }
    const response = await persistMutation(ctx, active);
    releaseMutation(ctx.request);
    return response;
  }

  async function runMutation(
    ctx: MutationContext & Pick<Context, "set">,
    handle: () => unknown
  ): Promise<unknown> {
    const settled = await beginMutation(ctx);
    if (settled) {
      return settled.answer;
    }
    try {
      const value = await handle();
      const completion: CompletionContext = Object.assign(ctx, { responseValue: value });
      return (await finishMutation(completion)) ?? value;
    } catch (error) {
      await abortMutation(ctx.request).catch(() => undefined);
      if (error instanceof MutationLeaseLost) {
        return leaseLostResponse();
      }
      throw error;
    }
  }

  owner.mutationFor = mutationFor;
  const plugin = new Elysia({ name: `furin-sync:${owner.id}` })
    .wrap(
      (fetch) =>
        (request, ...rest) =>
          ensureRequestScope(() => fetch(request, ...rest))
    )
    .derive("global", (ctx) => ({
      mutation: (requestOwners.get(ctx.request) ?? owner).mutationFor(ctx) as SyncMutation<Adapter>,
      invalidate: requestInvalidate(ctx.request),
    }))
    .onBeforeHandle(
      "global",
      csrfBeforeHandle(options.csrf, (request) => requestOwners.get(request) === owner)
    )
    .onBeforeHandle("global", (context) => {
      if (
        requestOwners.get(context.request) === owner &&
        isMutationMethod(context.request.method) &&
        !nonIdempotent.has(context.request)
      ) {
        prepareMutationHandler(context, (handle) => runMutation(context, handle));
      }
    })
    .onAfterHandle(
      "global",
      hideTransportResponse((context: CompletionContext) => {
        const journaled =
          requestOwners.get(context.request) === owner && nonIdempotent.has(context.request);
        return journaled ? journalMutation(context) : Promise.resolve(undefined);
      })
    )
    .onAfterHandle("global", async (ctx) => {
      if (requestOwners.get(ctx.request) !== owner) {
        return;
      }
      const url = liveReadIdentity(ctx);
      if (url === undefined) {
        return;
      }
      // A signed-out read is public: no session, so a shared page may hand it off.
      const principal = await verifiedSyncPrincipal(options, ctx as Context);
      const { adapter } = runtime();
      const identity: QueryReadIdentity = {
        ...url,
        ...(principal === undefined ? {} : { session: principalHash(adapter, principal) }),
        tokens: queryTags(url).map((tag) => queryToken(adapter, tag)),
      };
      ctx.set.headers["x-furin-query"] = serializeQueryHeader(identity);
    })
    .macro({ idempotent: idempotentRouteMacro });
  return plugin;
}

/** A successful data GET's URL identity: a raw Response (a Furin page, a file, a stream) is no live query. */
export function liveReadIdentity(
  context: Parameters<typeof urlIdentity>[0] &
    Pick<Context, "request" | "set"> & {
      responseValue?: unknown;
    }
): QueryIdentity | undefined {
  if (
    context.request.method !== "GET" ||
    isInternalRead(context.request) ||
    context.responseValue instanceof Response ||
    !isSuccessfulMutationResponse({
      set: context.set,
      responseValue:
        context.responseValue instanceof ElysiaStatus ? context.responseValue : undefined,
    })
  ) {
    return;
  }
  return urlIdentity(context);
}

/** Whether a `furinSync()` runtime owns the request's route. */
export function isSyncRequest(request: Request): boolean {
  return requestOwners.has(request);
}

export function furinSync<Adapter extends SyncAdapter>(options: SyncRuntimeOptions<Adapter>) {
  return (app: Elysia) => {
    let owner = syncOwners.get(options);
    if (!owner) {
      ownerId += 1;
      owner = { id: ownerId, mutationFor: () => undefined };
      syncOwners.set(options, owner);
    }
    const routeOwner = owner;
    app.onTransform(({ request }) => {
      requestOwners.set(request, routeOwner);
    });
    installMutationHandlers(app);
    bindSyncValidation(app);
    return app.use(createSyncPlugin(options, owner));
  };
}
