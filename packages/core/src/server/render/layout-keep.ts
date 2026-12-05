import type { Context } from "elysia";
import type { RuntimeData } from "../../client/internal/runtime-types.ts";
import { LAYOUT_KEEP_HEADER, type SerializedRouteMatch } from "../../shared/route-matches.ts";
import type { SearchParamsInput } from "../../shared/search-params.ts";
import { buildRouteRegex } from "../router/patterns.ts";
import type { ResolvedRoute } from "../router/types.ts";
import { observeQueryReads } from "../sync/query-context.ts";

/**
 * Names the data the layout at `index` of the chain loads for this request:
 * the layout, its own path params, and the query the page's loaders depend on
 * (its `loaderDeps`, otherwise the whole validated query). Opaque to the client.
 */
export function layoutKeepToken(route: ResolvedRoute, index: number, ctx: Context): string {
  const pattern = route.layouts[index - 1]?.pattern ?? "/";
  const params = Object.fromEntries(
    buildRouteRegex(pattern).paramNames.map((name) => [name, ctx.params?.[name]])
  );
  const query = ctx.query as SearchParamsInput;
  const loaderDeps = route.routeChain.at(-1)?.loaderDeps;
  const deps = loaderDeps ? loaderDeps(query) : query;
  return Bun.hash(
    JSON.stringify([index, route.routeChain[index]?.sourcePath, params, deps])
  ).toString(36);
}

/** The keep tokens a navigation data request sent. */
export function requestedLayoutKeeps(request: Request): ReadonlySet<string> {
  const header = request.headers.get(LAYOUT_KEEP_HEADER);
  return new Set(header ? header.split(",").map((token) => token.trim()) : []);
}

/** The layouts of one request offered for keeping, and the ones the client keeps. */
export class LayoutKeeps {
  readonly #keep: ReadonlySet<string>;
  /** Tokens of the layouts with `staleTime` loaded per request, by route-chain index. */
  readonly #tokens = new Map<number, string>();
  readonly #requested = new Set<number>();

  constructor(keep: ReadonlySet<string>) {
    this.#keep = keep;
  }

  /**
   * The layout loader at `index`, offered for keeping when `offer` (a run with
   * request data) and the layout declares `staleTime`. It starts now unless the client keeps the
   * layout: it then starts on the first read of a field it may return. A
   * layout that reads a Sync query is not offered: its bindings and the
   * server's invalidations need it to run. Neither is a layout that declares
   * `head()`: its head is resolved on the server, from the data its loader
   * returns. A read from a deferred promise can
   * start a kept layout after the response settled: its failure then belongs
   * to that read alone.
   */
  schedule(
    route: ResolvedRoute,
    index: number,
    ctx: Context,
    offer: boolean,
    start: () => Promise<RuntimeData>
  ): () => Promise<RuntimeData> {
    const layout = route.routeChain[index];
    const token =
      offer && layout?.staleTime && !layout.head ? layoutKeepToken(route, index, ctx) : undefined;
    let promise: Promise<RuntimeData> | undefined;
    const load = () => {
      if (!promise) {
        promise =
          token === undefined
            ? start()
            : observeQueryReads(start, () => this.#tokens.delete(index));
        promise.catch(() => undefined);
      }
      return promise;
    };
    if (token !== undefined) {
      this.#tokens.set(index, token);
    }
    if (token !== undefined && this.#keep.has(token)) {
      this.#requested.add(index);
    } else {
      load();
    }
    return load;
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
    matches: SerializedRouteMatch[],
    omitted: (index: number) => boolean
  ): void {
    for (const [index, token] of this.#tokens) {
      const match = matches[index];
      const staleTime = route.routeChain[index]?.staleTime;
      if (match?.status === "success" && staleTime) {
        const kept = this.#requested.has(index) && omitted(index);
        matches[index] = { ...match, keep: { ...(kept ? { kept: true } : {}), staleTime, token } };
      }
    }
  }
}
