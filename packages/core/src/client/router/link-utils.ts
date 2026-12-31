import { localeOfHref, localizeHref, localizePattern } from "../../shared/i18n.ts";
import { decodeInvalidationEntry, isInvalidatedPath } from "../../shared/invalidation-header.ts";
import { isWithinPrefix } from "../../shared/prefix.ts";
import {
  buildSearchParams,
  findSearchDefaultsForRouteTarget,
  type SearchParamsInput,
  type SearchRouteMetadata,
} from "../../shared/search-params.ts";

const HASH_FRAGMENT_RE = /#.*$/;
const QUERY_OR_HASH_RE = /[?#]/;
/** Strips one or more trailing slashes — used by `buildDataEndpoint` in static mode. */
export const TRAILING_SLASHES_RE = /\/+$/;

export type NavigationHrefPolicy = "blocked" | "external" | "internal";

export function navigationHrefPolicy(
  href: string,
  currentOrigin: string | undefined
): NavigationHrefPolicy {
  for (let index = 0; index < href.length; index += 1) {
    const code = href.charCodeAt(index);
    if (code <= 31 || code === 127) {
      return "blocked";
    }
  }
  let url: URL;
  try {
    url = new URL(href, currentOrigin ?? "http://localhost");
  } catch {
    return "blocked";
  }
  if (url.protocol === "mailto:") {
    return "external";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "blocked";
  }
  if (currentOrigin === undefined) {
    return href.startsWith("http://") || href.startsWith("https://") || href.startsWith("//")
      ? "external"
      : "internal";
  }
  return url.origin === currentOrigin ? "internal" : "external";
}

export function decodeHashFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

export function isSameOriginFetchResult(
  input: RequestInfo | URL,
  responseUrl: string,
  currentOrigin: string
): boolean {
  if (responseUrl.length === 0) {
    return false;
  }
  try {
    let inputUrl: string;
    if (typeof input === "string") {
      inputUrl = input;
    } else if (input instanceof URL) {
      inputUrl = input.href;
    } else {
      inputUrl = input.url;
    }
    return (
      new URL(inputUrl, currentOrigin).origin === currentOrigin &&
      new URL(responseUrl, currentOrigin).origin === currentOrigin
    );
  } catch {
    return false;
  }
}

/**
 * Substitutes typed path params into a route pattern: `/board/:boardId` with
 * `{ boardId: 42 }` → `/board/42`. An optional `/:lang?` segment is dropped
 * when its param is absent. The `*` wildcard segment (catch-all) is
 * replaced from `params._splat`. Unknown segments are left untouched so
 * partially-applied patterns stay visible.
 *
 * @internal Exported for unit testing only.
 */
export function applyLinkParams(
  to: string,
  params: Record<string, string | number> | null | undefined
): string {
  const values = params ?? {};
  let url = to
    .replaceAll(/\/:([a-zA-Z0-9_]+)\?(?=\/|$)/g, (_match: string, name: string) =>
      values[name] === undefined || values[name] === ""
        ? ""
        : `/${encodeURIComponent(String(values[name]))}`
    )
    .replaceAll(/:([a-zA-Z0-9_]+)/g, (match: string, name: string) =>
      name in values ? encodeURIComponent(String(values[name])) : match
    );
  if (url === "") {
    url = "/";
  }
  const wildcard: string | number | undefined = values._splat;
  if (wildcard !== undefined && url.includes("/*")) {
    const encodedWildcard = String(wildcard).split("/").map(encodeURIComponent).join("/");
    url = url.replace("/*", () => `/${encodedWildcard}`);
  }
  return url;
}

export interface RuntimeRouteTarget {
  hash?: string;
  params?: object;
  search?: object;
  to: string;
}

export function resolveRouteTarget(
  target: RuntimeRouteTarget,
  routes: SearchRouteMetadata[]
): string {
  const path = applyLinkParams(
    target.to,
    target.params as Record<string, string | number> | undefined
  );
  return buildHref(
    path,
    target.search as SearchParamsInput | undefined,
    target.hash,
    findSearchDefaultsForRouteTarget(path, routes)
  );
}

/**
 * The validated search a structured destination will read, as far as the
 * client knows it: `search` over the route's schema defaults, empty values
 * dropped like the URL drops them. Undefined when `path` carries its own
 * query string, which only the server parses.
 */
export function resolveTargetSearch(
  path: string,
  search: object | null | undefined,
  routes: SearchRouteMetadata[]
): SearchParamsInput | undefined {
  if (path.includes("?")) {
    return;
  }
  const resolved: SearchParamsInput = { ...findSearchDefaultsForRouteTarget(path, routes) };
  for (const [key, value] of Object.entries(search ?? {})) {
    if (value !== null && value !== undefined) {
      resolved[key] = value;
    }
  }
  return resolved;
}

/**
 * Builds a full href string from a pathname, optional search params, and optional hash.
 * Null/undefined search values are omitted.
 *
 * @internal Exported for unit testing only.
 */
export function buildHref(
  to: string,
  search: SearchParamsInput | null | undefined,
  hash: string | undefined,
  searchDefaults?: SearchParamsInput
): string {
  let url = to;
  if (search && Object.keys(search).length > 0) {
    const params = buildSearchParams(search, searchDefaults);
    const qs = params.toString();
    if (qs) {
      url += `?${qs}`;
    }
  }
  if (hash) {
    url += `#${hash}`;
  }
  return url;
}

/**
 * Parses the `X-Furin-Revalidate` response header and calls `invalidate` for
 * each path entry. Header format: `"/path1,/path2:layout,/path3"`
 */
export function applyRevalidateHeader(
  headers: Headers,
  invalidate: (path: string, type: "page" | "layout" | undefined) => void
): void {
  const headerValue = headers.get("x-furin-revalidate");
  if (!headerValue) {
    return;
  }
  applyRevalidateEntries(headerValue.split(","), invalidate);
}

export function applyRevalidateEntries(
  entries: Iterable<string>,
  invalidate: (path: string, type: "page" | "layout" | undefined) => void
): void {
  for (const entry of entries) {
    const { path, type } = decodeInvalidationEntry(entry);
    if (!path) {
      continue;
    }
    invalidate(path, type);
  }
}

/**
 * Returns `true` when `currentPath` is targeted by at least one invalidation entry.
 *
 * @internal Exported for unit testing only.
 */
export function shouldAutoRefreshPath(
  currentPath: string,
  invalidations: ReadonlyArray<{ path: string; type: "page" | "layout" }>
): boolean {
  const normalize = (path: string) =>
    path
      .split("/")
      .map((segment) => encodeURIComponent(decodeHashFragment(segment).toWellFormed()))
      .join("/");
  const normalizedCurrent = normalize(currentPath.split("?")[0] ?? currentPath);
  return invalidations.some(({ path, type }) =>
    isInvalidatedPath(normalizedCurrent, normalize(path), type)
  );
}

export function stripHashFromHref(href: string): string {
  return href.replace(HASH_FRAGMENT_RE, "");
}

/** Strips trailing slashes from a pathname or href. Root `/` is preserved.
 *  Query strings and hashes are preserved and re-attached after normalization. */
export function normalizeHref(href: string): string {
  const url = new URL(href, "http://localhost");
  let { pathname } = url;
  if (pathname !== "/") {
    pathname = pathname.replace(/\/+$/g, "");
  }
  return pathname + url.search + url.hash;
}

/** Strips a single trailing slash from a pathname. Root `/` and empty string are preserved. */
function normalizePath(path: string): string {
  if (path === "/" || path === "") {
    return path;
  }
  return path.endsWith("/") ? path.slice(0, -1) : path;
}

/**
 * Decides whether a native `<a>` click should be intercepted and converted
 * to an SPA navigation. Returns the logical href to navigate to, or `null`
 * when the browser should handle the click normally.
 *
 * @internal Exported for unit testing only.
 */
export function shouldInterceptClick(
  anchor: { href: string; target: string; hasAttribute: (name: string) => boolean },
  event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  basePath: string,
  currentOrigin: string
): string | null {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return null;
  }

  if (anchor.target && anchor.target !== "_self") {
    return null;
  }

  if (anchor.hasAttribute("download")) {
    return null;
  }

  const { href } = anchor;
  if (!href) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(href, currentOrigin);
  } catch {
    return null;
  }

  if (url.origin !== currentOrigin) {
    return null;
  }

  if (!isWithinPrefix(normalizePath(url.pathname), normalizePath(basePath))) {
    return null;
  }
  return normalizeHref(toLogical(url.pathname, basePath)) + url.search + url.hash;
}

/**
 * The logical href a navigation `to` names. A prefixed mount's generated
 * route keys carry its prefix (`/admin/menu`), so a `to` already under
 * `basePath` is read as physical and stripped; any other `to` (`/menu`) is
 * logical already. A route whose logical path itself starts with the prefix
 * is therefore reached by its full physical path (`/admin/admin/x`).
 */
export function logicalTo(to: string, basePath: string): string {
  const pathEnd = to.search(QUERY_OR_HASH_RE);
  const pathname = pathEnd === -1 ? to : to.slice(0, pathEnd);
  if (!(basePath && isWithinPrefix(pathname, basePath))) {
    return to;
  }
  return toLogical(pathname, basePath) + to.slice(pathname.length);
}

/**
 * How the current mount may spell the route `to` names, to compare with the
 * active pattern or href: generated keys carry the mount's prefix, which
 * patterns and hrefs do not, and leave out the i18n locale, which they start with.
 */
export function routeSpellings(
  to: string,
  { basePath, i18n }: { basePath: string; i18n?: boolean | undefined },
  currentHref: string
): string[] {
  const logical = logicalTo(to, basePath);
  const locale = localeOfHref(i18n, currentHref);
  return locale === undefined
    ? [logical]
    : [logical, localizePattern(logical), localizeHref(logical, locale)];
}

/** Strips basePath prefix from a physical pathname, returning the logical path. */
export function toLogical(physicalPathname: string, basePath: string): string {
  // The path boundary check keeps "/furin" from matching "/furinity/foo".
  if (basePath && isWithinPrefix(physicalPathname, basePath)) {
    return physicalPathname.slice(basePath.length) || "/";
  }
  return physicalPathname;
}
