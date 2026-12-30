import type { RuntimePage } from "../../client/internal/runtime-types.ts";
import { compareRouteSpecificity } from "../../shared/route-specificity.ts";
import type { ResolvedRoute } from "./types.ts";

// biome-ignore lint/performance/noBarrelFile: preserve the existing comparator import while sharing its implementation with the client.
export { compareRouteSpecificity } from "../../shared/route-specificity.ts";

export function resolveRouteRevalidate(page: RuntimePage): number | undefined {
  return page.revalidate ?? page._route.revalidate;
}

export function resolveDocumentMode(route: ResolvedRoute): "ssr" | "ssg" | "isr" {
  if (
    route.mode === "ssr" ||
    route.routeChain.some((entry) => entry.mode === "ssr" && entry.loader !== undefined)
  ) {
    return "ssr";
  }
  return route.mode === "isr" ||
    route.routeChain.some((entry) => entry.mode === "isr" && entry.loader !== undefined)
    ? "isr"
    : "ssg";
}

export function resolveDocumentRevalidate(route: ResolvedRoute): number | undefined {
  if (resolveDocumentMode(route) !== "isr") {
    return;
  }
  const intervals = route.routeChain
    .filter((entry) => entry.mode === "isr" && entry.loader !== undefined)
    .map((entry) => entry.revalidate ?? 60);
  if (route.mode === "isr") {
    intervals.push(resolveRouteRevalidate(route.page) ?? 60);
  }
  return Math.min(...intervals);
}

/**
 * Age (s) from which an ISR document is rendered again before it is served:
 * the shortest `expire` in the chain, `undefined` when none declares one.
 */
export function resolveDocumentExpire(route: ResolvedRoute): number | undefined {
  if (resolveDocumentMode(route) !== "isr") {
    return;
  }
  const expires = route.routeChain
    .filter((entry) => entry.mode === "isr" && entry.loader !== undefined)
    .map((entry) => entry.expire);
  if (route.mode === "isr") {
    expires.push(route.page.expire ?? route.page._route.expire);
  }
  const declared = expires.filter((expire) => expire !== undefined);
  return declared.length === 0 ? undefined : Math.min(...declared);
}

/** A page's rendering mode: `config()` requires one, so nothing is inferred. */
export function resolveMode(page: RuntimePage): "ssr" | "ssg" | "isr" {
  return page._route.mode ?? page.mode ?? "ssr";
}

/** Param name of a catch-all segment (`*` in patterns), as in TanStack Start. */
export const SPLAT_PARAM = "_splat";

const REGEX_META_CHARS_RE = /[.*+?^${}()|[\]\\]/g;

export function escapeRegExp(value: string): string {
  return value.replace(REGEX_META_CHARS_RE, "\\$&");
}

/**
 * Unanchored regex source for a route pattern: literal characters (e.g. dots
 * in `v1.0`) are escaped, each `:param` becomes `sources.param` and `*`
 * becomes `sources.catchAll`. `paramNames` lists them in order (`_splat` for
 * the catch-all).
 */
export function routePatternRegexSource(
  pattern: string,
  sources: { catchAll: string; param: string }
): { paramNames: string[]; source: string } {
  const paramNames: string[] = [];
  let source = "";
  let i = 0;
  while (i < pattern.length) {
    if (pattern[i] === ":") {
      i += 1;
      const start = i;
      while (i < pattern.length && pattern[i] !== "/") {
        i += 1;
      }
      const name = pattern.slice(start, i);
      if (name.endsWith("?") && source.endsWith("/")) {
        // `/:lang?` matches with or without its segment, slash included.
        paramNames.push(name.slice(0, -1));
        source = `${source.slice(0, -1)}(?:/${sources.param})?`;
      } else {
        paramNames.push(name);
        source += sources.param;
      }
    } else if (pattern[i] === "*") {
      paramNames.push(SPLAT_PARAM);
      // Elysia serves `/docs` from `/docs/*` too, with an empty splat.
      source = source.endsWith("/")
        ? `${source.slice(0, -1)}(?:/${sources.catchAll})?`
        : source + sources.catchAll;
      i += 1;
    } else {
      const ch = pattern[i];
      if (ch !== undefined) {
        source += escapeRegExp(ch);
      }
      i += 1;
    }
  }
  return { paramNames, source };
}

/**
 * Builds an anchored regex from a route pattern with one capture group per
 * `:param` / `*` segment, and returns `{ regex, paramNames }`.
 */
export function buildRouteRegex(pattern: string): { regex: RegExp; paramNames: string[] } {
  const { paramNames, source } = routePatternRegexSource(pattern, {
    catchAll: "(.*)",
    param: "([^/]+)",
  });
  return {
    paramNames,
    regex: new RegExp(`^${source}${pattern === "/" || pattern.endsWith("/") ? "" : "/?"}$`),
  };
}

export interface RoutePatternLike {
  pattern: string;
}

export interface RouteMatch<TRoute extends RoutePatternLike> {
  params: Record<string, string>;
  route: TRoute;
}

interface CompiledRoutePattern<TRoute extends RoutePatternLike> {
  paramNames: string[];
  regex: RegExp;
  route: TRoute;
}

const ENCODED_SEPARATOR_RE = /%(?=2f|5c)/gi;

/** Decodes a path param as Elysia does: every escape but `%2F`/`%5C`, so no segment gains a separator. */
function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value.replace(ENCODED_SEPARATOR_RE, "%25"));
  } catch {
    return value;
  }
}

/**
 * The value a request for a raw param's URL carries: `"a/b"` and `"a%2Fb"` both read `"a%2Fb"`.
 * A catch-all (`_splat`, Elysia's `*`) keeps its slashes.
 */
export function canonicalPathParam(name: string, value: string): string {
  const segments = name === SPLAT_PARAM || name === "*" ? value.split("/") : [value];
  return segments.map((segment) => decodeParam(encodeURIComponent(segment))).join("/");
}

/** An empty catch-all is `""`; an optional segment that did not match stays unset. */
function matchedParams(paramNames: string[], match: RegExpExecArray): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [index, name] of paramNames.entries()) {
    const value = match[index + 1];
    if (value !== undefined) {
      params[name] = decodeParam(value);
    } else if (name === SPLAT_PARAM) {
      params[name] = "";
    }
  }
  return params;
}

export function buildRouteMatcher<TRoute extends RoutePatternLike>(
  routes: TRoute[]
): (pathname: string) => RouteMatch<TRoute> | null {
  const compiled = routes
    .map((route): CompiledRoutePattern<TRoute> => {
      const { regex, paramNames } = buildRouteRegex(route.pattern);
      return { paramNames, regex, route };
    })
    .sort((a, b) => compareRouteSpecificity(b.route.pattern, a.route.pattern));

  return (pathname) => {
    for (const candidate of compiled) {
      const match = candidate.regex.exec(pathname);
      if (!match) {
        continue;
      }
      return { params: matchedParams(candidate.paramNames, match), route: candidate.route };
    }
    return null;
  };
}
