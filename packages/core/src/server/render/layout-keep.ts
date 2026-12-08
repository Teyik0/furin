import type { Context } from "elysia";
import type { RuntimeData, RuntimeRoute } from "../../client/internal/runtime-types.ts";
import { isDeferred } from "../../shared/defer.ts";
import {
  LAYOUT_KEEP_HEADER,
  type SerializedRouteMatch,
  serializedRouteMatches,
} from "../../shared/route-matches.ts";
import type { SearchParamsInput } from "../../shared/search-params.ts";
import { localeOfParams } from "../i18n.ts";
import { buildRouteRegex } from "../router/patterns.ts";
import type { ResolvedRoute } from "../router/types.ts";
import { observeQueryReads } from "../sync/query-context.ts";
import { resolveRouteHead } from "./route-head.ts";
import type { SearchReads } from "./search-reads.ts";

/** The route context every segment receives: no loader returns it. */
const CONTEXT_FIELDS = new Set(["params", "path", "query"]);

/**
 * Names the data the layout at `index` of the chain loads for this request:
 * the layout, its own path params, and the query params its loader read
 * (`undefined`: the whole validated query). The params read follow the hash,
 * so a later request can check the token against its own values.
 */
export function layoutKeepToken(
  route: ResolvedRoute,
  index: number,
  ctx: Context,
  reads: readonly string[] | undefined
): string {
  const pattern = route.layouts[index - 1]?.pattern ?? "/";
  const params = Object.fromEntries(
    buildRouteRegex(pattern).paramNames.map((name) => [name, ctx.params?.[name]])
  );
  const query = ctx.query as SearchParamsInput;
  const deps =
    reads === undefined ? query : Object.fromEntries(reads.map((key) => [key, query[key]]));
  const hash = Bun.hash(
    // The root layout has no pattern of its own: an i18n mount keys it by locale too.
    JSON.stringify([
      index,
      route.routeChain[index]?.sourcePath,
      params,
      deps,
      localeOfParams(ctx.params),
    ])
  ).toString(36);
  return reads === undefined ? hash : `${hash}~${reads.map(encodeURIComponent).join("+")}`;
}

/** The params a keep token names; `undefined`: the whole query, or a malformed token. */
function keepTokenReads(token: string): readonly string[] | undefined {
  const at = token.indexOf("~");
  if (at === -1) {
    return;
  }
  const keys = token.slice(at + 1);
  try {
    return keys === "" ? [] : keys.split("+").map(decodeURIComponent);
  } catch {
    // Not a token this server gave: it matches no layout.
    return undefined;
  }
}

/** The keep tokens a navigation data request sent. */
export function requestedLayoutKeeps(request: Request): ReadonlySet<string> {
  const header = request.headers.get(LAYOUT_KEEP_HEADER);
  return new Set(header ? header.split(",").map((token) => token.trim()) : []);
}

interface LayoutOffer {
  /** Whether the loader returned `defer()` data, which may read the query later. */
  deferred: boolean;
  /** The client's token when it keeps the layout. */
  kept: string | undefined;
  /** The query params the layout's loader read. */
  reads: SearchReads;
}

/** The layouts of one request offered for keeping, and the ones the client keeps. */
export class LayoutKeeps {
  readonly #keep: ReadonlySet<string>;
  /** The layouts with `staleTime` loaded per request, by route-chain index. */
  readonly #offers = new Map<number, LayoutOffer>();
  readonly #requested = new Set<number>();
  /** Loaders of the kept layouts no read has started yet. */
  readonly #unstarted = new Map<number, () => Promise<RuntimeData>>();

  constructor(keep: ReadonlySet<string>) {
    this.#keep = keep;
  }

  /**
   * The layout loader at `index`, offered for keeping when `offer` (a run with
   * request data) and the layout declares `staleTime`. It starts now unless the client keeps the
   * layout: it then starts on the first read of a field it may return. A
   * layout that reads a Sync query is not offered: its bindings and the
   * server's invalidations need it to run. A read from a deferred promise can
   * start a kept layout after the response settled: its failure then belongs
   * to that read alone.
   */
  schedule(
    route: ResolvedRoute,
    index: number,
    ctx: Context,
    offer: boolean,
    reads: SearchReads,
    start: () => Promise<RuntimeData>
  ): () => Promise<RuntimeData> {
    const offered = offer && Boolean(route.routeChain[index]?.staleTime);
    const layoutOffer: LayoutOffer = {
      deferred: false,
      kept: offered ? this.#keptToken(route, index, ctx) : undefined,
      reads,
    };
    let promise: Promise<RuntimeData> | undefined;
    const load = () => {
      if (!promise) {
        this.#unstarted.delete(index);
        promise = offered ? observeQueryReads(start, () => this.#offers.delete(index)) : start();
        // Deferred fields may read the query after the tokens are given.
        promise.then(
          (data) => {
            layoutOffer.deferred = isDeferred(data);
          },
          () => undefined
        );
      }
      return promise;
    };
    if (offered) {
      this.#offers.set(index, layoutOffer);
    }
    if (layoutOffer.kept === undefined) {
      load();
    } else {
      // The kept data was loaded with these params, unchanged since.
      reads.record(keepTokenReads(layoutOffer.kept));
      this.#requested.add(index);
      this.#unstarted.set(index, load);
    }
    return load;
  }

  /** The requested token that still names the layout's data for this request. */
  #keptToken(route: ResolvedRoute, index: number, ctx: Context): string | undefined {
    for (const token of this.#keep) {
      if (layoutKeepToken(route, index, ctx, keepTokenReads(token)) === token) {
        return token;
      }
    }
  }

  /**
   * Runs the route's `head()`s on `data`, the payload so far, and starts the
   * kept layouts they read a field of: a field the layout may return that no
   * loaded segment between it and the reading head returns. Returns whether
   * any started; a head that throws on a missing field reads again once they
   * loaded.
   */
  startHeadReads(route: ResolvedRoute, data: () => RuntimeData): boolean {
    if (this.#unstarted.size === 0) {
      return false;
    }
    const payload = data();
    const matches = serializedRouteMatches(payload);
    let started = false;
    const read = (segment: number, field: string | symbol) => {
      if (typeof field !== "string" || CONTEXT_FIELDS.has(field)) {
        return;
      }
      for (const [index, load] of [...this.#unstarted]) {
        const keys = route.loaderKeysByLoader?.[index] ?? null;
        const shadowed = matches
          .slice(index + 1, segment + 1)
          .some((match) => match.status === "success" && Object.hasOwn(match.fields, field));
        if (index <= segment && (keys === null || keys.includes(field)) && !shadowed) {
          load();
          started = true;
        }
      }
    };
    const observe = <Segment extends Pick<RuntimeRoute, "head">>(
      segment: Segment,
      index: number
    ) =>
      segment.head
        ? {
            ...segment,
            head: (props: RuntimeData) =>
              segment.head?.(
                new Proxy(props, {
                  get: (target, field, receiver) => {
                    read(index, field);
                    return Reflect.get(target, field, receiver);
                  },
                  has: (target, field) => {
                    read(index, field);
                    return Reflect.has(target, field);
                  },
                })
              ),
          }
        : segment;
    resolveRouteHead(
      route.routeChain.map(observe),
      observe(route.page, route.routeChain.length),
      payload,
      route.routeChain.length + 1,
      undefined
    );
    return started;
  }

  /** Whether the client asked to keep the layout at `index`. */
  requested(index: number): boolean {
    return this.#requested.has(index);
  }

  /**
   * Gives each offered layout its keep token, marked `kept` when the client
   * keeps it and `omitted` says its data is not in the payload.
   */
  mark(
    route: ResolvedRoute,
    ctx: Context,
    matches: SerializedRouteMatch[],
    omitted: (index: number) => boolean
  ): void {
    for (const [index, offer] of this.#offers) {
      const match = matches[index];
      const staleTime = route.routeChain[index]?.staleTime;
      if (match?.status === "success" && staleTime) {
        const kept = omitted(index) ? offer.kept : undefined;
        const token =
          kept ??
          layoutKeepToken(route, index, ctx, offer.deferred ? undefined : offer.reads.list());
        matches[index] = {
          ...match,
          keep: { ...(kept === undefined ? {} : { kept: true }), staleTime, token },
        };
      }
    }
  }
}
