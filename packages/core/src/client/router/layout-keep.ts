import {
  ROUTE_MATCHES_KEY,
  type SerializedRouteMatch,
  serializedRouteMatches,
} from "../../shared/route-matches.ts";
import type { RuntimeData } from "../internal/runtime-types.ts";
import type { RouterState } from "./types.ts";

/** When the data of a layout with `staleTime` was loaded. */
export interface LayoutStamp {
  /** Cache generation the request started at: any later invalidation makes it stale. */
  generation: number;
  loadedAt: number;
  staleTime: number;
}

/** Layouts of the committed page a navigation asks the server to keep. */
export interface LayoutKeepRequest {
  from: RouterState;
  tokens: string[];
}

/** The layouts of `state` loaded less than their `staleTime` ago, with no invalidation since. */
export function keepableLayouts(
  state: RouterState,
  generation: number,
  now: number
): LayoutKeepRequest | undefined {
  const tokens = Object.entries(state.layoutStamps ?? {})
    .filter(
      ([, stamp]) => stamp.generation === generation && now - stamp.loadedAt < stamp.staleTime
    )
    .map(([token]) => token);
  return tokens.length > 0 ? { from: state, tokens } : undefined;
}

/**
 * Puts a kept layout's field back into the flat page data, where the deepest
 * segment owns a name: a deeper owner keeps it, a shallower one moves to its
 * `__furinMatch` slot, as the server's flattening does.
 */
function restoreField(
  data: RuntimeData,
  matches: SerializedRouteMatch[],
  index: number,
  field: string,
  value: unknown
): void {
  const own = matches[index];
  if (own?.status !== "success") {
    return;
  }
  const owners = matches.map((match) =>
    match.status === "success" && Object.hasOwn(match.fields, field) ? match : undefined
  );
  if (owners.slice(index + 1).some(Boolean)) {
    const slot = `__furinMatch${index}:${field}`;
    data[slot] = value;
    own.fields[field] = slot;
    return;
  }
  for (const [shallower, match] of owners.slice(0, index).entries()) {
    if (match?.fields[field] === field) {
      const slot = `__furinMatch${shallower}:${field}`;
      data[slot] = data[field];
      match.fields[field] = slot;
    }
  }
  data[field] = value;
  own.fields[field] = field;
}

/**
 * Stamps the layouts a payload offers for keeping, and restores the data of
 * the ones the server kept from the page the request was sent from.
 */
export function settleLayouts(
  data: RuntimeData,
  keep: LayoutKeepRequest | undefined,
  loaded: { generation: number; loadedAt: number }
): Pick<RouterState, "data" | "keptUntil" | "layoutStamps"> {
  const matches = serializedRouteMatches(data).map((match) =>
    match.status === "success" ? { ...match, fields: { ...match.fields } } : match
  );
  if (!matches.some((match) => match.status === "success" && match.keep)) {
    return { data };
  }
  const settled: RuntimeData = { ...data, [ROUTE_MATCHES_KEY]: matches };
  const layoutStamps: { [token: string]: LayoutStamp } = {};
  let keptUntil: number | undefined;
  const previous = keep ? serializedRouteMatches(keep.from.data) : [];
  for (const [index, match] of matches.entries()) {
    if (match.status !== "success" || match.keep === undefined) {
      continue;
    }
    const { kept, staleTime, token } = match.keep;
    if (!kept) {
      layoutStamps[token] = { ...loaded, staleTime };
      continue;
    }
    // The server keeps only tokens this request sent, all from `keep.from`.
    const stamp = keep?.from.layoutStamps?.[token];
    const held = previous[index];
    if (!(keep && stamp && held?.status === "success" && held.keep?.token === token)) {
      throw new Error(`[furin] The server kept a layout this page does not hold (${token}).`);
    }
    layoutStamps[token] = stamp;
    keptUntil = Math.min(keptUntil ?? Number.POSITIVE_INFINITY, stamp.loadedAt + stamp.staleTime);
    for (const [field, key] of Object.entries(held.fields)) {
      if (!Object.hasOwn(match.fields, field)) {
        restoreField(settled, matches, index, field, keep.from.data[key]);
      }
    }
  }
  return { data: settled, keptUntil, layoutStamps };
}
