// Routing i18n shared by the server, the build and the browser router: the
// locale is the first segment of every page URL under the mount prefix.

import type { Register } from "@teyik0/furin/routes";

/**
 * Locale code of the application, registered with
 * `declare module "@teyik0/furin/routes" { interface Register { locale: "fr" | "en" } }`.
 */
export type Locale = Register extends { locale: infer Code extends string } ? Code : string;

/**
 * `locale` of the loader, `head()` and component contexts, typed once the
 * application registers its locales: an app without i18n has none.
 */
export type LocaleContext = Register extends { locale: infer Code extends string }
  ? { readonly locale: Code }
  : NonNullable<unknown>;

/** Param name of the locale segment Furin prepends to every page pattern. */
export const LOCALE_PARAM = "locale";

/** Cookie remembering the locale a visitor chose with `<Link locale>`. */
export const LOCALE_COOKIE = "FURIN_LOCALE";

/** Global slot of the server's reader of the render in scope, read by `getLocale()`. */
export const SERVER_LOCALE_READER = Symbol.for("furin.i18n.serverLocale");

const LOCALE_PATTERN = `/:${LOCALE_PARAM}`;

/** `/panier` → `/:locale/panier`, `/` → `/:locale`. */
export function localizePattern(pattern: string): string {
  return pattern === "/" ? LOCALE_PATTERN : `${LOCALE_PATTERN}${pattern}`;
}

/** `/:locale/panier` → `/panier`; a pattern without the locale segment is returned as is. */
export function delocalizePattern(pattern: string): string {
  if (pattern === LOCALE_PATTERN) {
    return "/";
  }
  return pattern.startsWith(`${LOCALE_PATTERN}/`) ? pattern.slice(LOCALE_PATTERN.length) : pattern;
}

/** First segment of a logical path: `/fr/panier` → `fr`, `/` → `""`. */
export function firstSegment(logicalPath: string): string {
  const end = logicalPath.indexOf("/", 1);
  return logicalPath.slice(1, end === -1 ? undefined : end);
}

/** `/fr/panier` → `/panier`, `/fr` → `/`. */
export function stripLocaleSegment(logicalPath: string): string {
  const end = logicalPath.indexOf("/", 1);
  return end === -1 ? "/" : logicalPath.slice(end);
}

/** `/panier` → `/fr/panier`, `/` → `/fr`. Query strings and hashes are kept. */
export function withLocaleSegment(logicalHref: string, locale: string): string {
  return logicalHref === "/" || logicalHref.startsWith("/?") || logicalHref.startsWith("/#")
    ? `/${locale}${logicalHref.slice(1)}`
    : `/${locale}${logicalHref}`;
}

const ABSOLUTE_OR_RELATIVE_RE = /^(?:[a-z][a-z\d+.-]*:|\/\/|[^/])/i;

/**
 * The locale a page URL serves, from its logical href (prefix stripped):
 * its first segment under an i18n mount, `undefined` without i18n.
 */
export function localeOfHref(i18n: boolean | undefined, logicalHref: string): string | undefined {
  if (i18n !== true) {
    return;
  }
  const segment = firstSegment(new URL(logicalHref, "http://furin.local").pathname);
  return segment === "" ? undefined : decodeURIComponent(segment);
}

/**
 * A logical destination under `locale`: `/cart` → `/fr/cart`. Destinations
 * that are no internal path (URLs, `?query`, `#hash`) and hrefs outside an
 * i18n mount (`locale` undefined) are returned as is.
 */
export function localizeHref(to: string, locale: string | undefined): string {
  return locale === undefined || ABSOLUTE_OR_RELATIVE_RE.test(to)
    ? to
    : withLocaleSegment(to, encodeURIComponent(locale));
}

/** Remembers the visitor's choice for the redirect of URLs without locale. */
export function rememberLocale(locale: string): void {
  // biome-ignore lint/suspicious/noDocumentCookie: one first-party preference cookie, no store needed.
  document.cookie = `${LOCALE_COOKIE}=${encodeURIComponent(locale)}; path=/; max-age=31536000; samesite=lax`;
}
