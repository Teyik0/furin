import { AsyncLocalStorage } from "node:async_hooks";
import type { CacheTag } from "../furin.ts";
import {
  delocalizePattern,
  firstSegment,
  LOCALE_COOKIE,
  LOCALE_PARAM,
  type Locale,
  localizePattern,
  SERVER_LOCALE_READER,
  stripLocaleSegment,
  withLocaleSegment,
} from "../shared/i18n.ts";
import { isNotFoundError } from "../shared/not-found.ts";
import { physicalPath } from "../shared/prefix.ts";
import type { SiteContext, SiteKeyContext } from "../shared/site.ts";
import { cachedTaggedValue, expireTaggedValues } from "./cache/tagged-value.ts";
import { currentInstance, type FurinInstance, instanceSlot } from "./instance.ts";
import { IS_DEV } from "./runtime-env.ts";
import { hasSiteData, siteCacheKey, siteDataTags, siteField, siteFields } from "./site.ts";

export type { Locale } from "../shared/i18n.ts";

/** The locales a mount serves right now, read from `i18n.resolve()`. */
export interface LiveLocales {
  /** Where a URL without locale segment goes when the visitor states no preference. */
  readonly defaultLocale: Locale;
  /** Locales whose pages are served; any other locale of `i18n.locales` answers 404. */
  readonly locales: readonly Locale[];
}

/** `furin({ i18n })`: the locale segment every page URL starts with. */
export interface FurinI18nOptions {
  /**
   * Every locale the application can ever serve. A first URL segment outside
   * this list is a path, not a locale: the request is redirected under the
   * detected locale. Fixed at build time.
   */
  readonly locales: readonly Locale[];
  /**
   * Public origin of the hreflang links, which search engines want absolute:
   * `"https://example.com"`, or one per site under `furin({ site })`:
   * `({ site }) => \`https://${site}\``. Defaults to Vercel's production
   * domain, like Next.js's `metadataBase`; elsewhere the links stay
   * path-absolute.
   */
  readonly origin?: string | ((context: SiteKeyContext) => string);
  /**
   * The locales served right now, of the request's site under
   * `furin({ site })`, whose `siteData` it reads. Cached under `tags`, in the
   * shared `pageCache` if any, else in the runtime cache (the platform's on
   * Vercel): `revalidateTag()` of one of them resolves again.
   */
  readonly resolve: (context: SiteContext) => Promise<LiveLocales>;
  /**
   * Seconds the locale list is served before `resolve()` reads it again,
   * like an ISR page: past them, the next request is served the list known
   * and reads it again in the background, once at a time. A list that
   * changed expires `tags`, as `revalidateTag()` would, so the pages built
   * against the old one go with it, then is stored: no request reads it
   * again. A read that fails keeps the list known and is tried again
   * `revalidate` seconds later. Without it, only `tags` expire the list.
   */
  readonly revalidate?: number;
  /**
   * Cache tags of the locale list, or one list per site under
   * `furin({ site })`: `({ site }) => [\`locales:${site}\`]`, tags built at
   * request time, which `FurinCacheTags` does not list. Every page of the
   * mount (of the site) carries them, so one `revalidateTag()` drops the
   * cached list and every cached page, whose alternates and existence depend
   * on it.
   */
  readonly tags: readonly CacheTag[] | ((context: SiteKeyContext) => readonly string[]);
}

/** The locale a render serves, and the live locales it was resolved against. */
export interface LocaleScope {
  readonly live: LiveLocales;
  readonly locale: string;
  /** Logical path without its locale segment: `/panier`. */
  readonly path: string;
}

/** `revalidateTag()`, which this module cannot import: it imports this one. */
type ExpireTags = (tags: readonly string[]) => Promise<unknown>;

interface I18nBinding {
  readonly expireTags: ExpireTags;
  readonly options: FurinI18nOptions;
}

const i18nSlot = instanceSlot<{ binding: I18nBinding | undefined }>(() => ({
  binding: undefined,
}));
const localeStorage = new AsyncLocalStorage<LocaleScope>();

export function bindI18n(
  instance: FurinInstance,
  options: FurinI18nOptions | undefined,
  expireTags: ExpireTags
): void {
  if (options !== undefined) {
    assertI18nOptions(options);
  }
  i18nSlot(instance).binding = options === undefined ? undefined : { expireTags, options };
}

export function i18nOptions(instance: FurinInstance): FurinI18nOptions | undefined {
  return i18nSlot(instance).binding?.options;
}

function assertI18nOptions({ locales, origin, revalidate, tags }: FurinI18nOptions): void {
  if (locales.length === 0 || new Set(locales).size !== locales.length) {
    throw new Error("[furin] i18n.locales must list distinct locales.");
  }
  const invalid = locales.find((locale) => locale.length === 0 || locale.includes("/"));
  if (invalid !== undefined) {
    throw new Error(`[furin] i18n.locales: ${JSON.stringify(invalid)} is not a URL segment.`);
  }
  if (typeof tags !== "function") {
    assertI18nTags(tags);
  }
  if (revalidate !== undefined && !(Number.isFinite(revalidate) && revalidate > 0)) {
    throw new Error(
      `[furin] i18n.revalidate: ${JSON.stringify(revalidate)} is not a positive number of seconds.`
    );
  }
  if (typeof origin === "string") {
    assertOrigin(origin);
  }
  if (origin === undefined && publicOrigin(undefined) === "" && !IS_DEV) {
    console.warn(
      "[furin] i18n.origin is not set: hreflang links are path-absolute, which search engines may ignore."
    );
  }
}

function assertI18nTags(tags: readonly string[]): readonly string[] {
  if (tags.length === 0) {
    throw new Error(
      "[furin] i18n.tags needs at least one cache tag: revalidateTag() of it is how a locale goes live or offline."
    );
  }
  return tags;
}

function assertOrigin(origin: string): string {
  if (!URL.canParse(origin)) {
    throw new Error(`[furin] i18n.origin: ${JSON.stringify(origin)} is not an absolute URL.`);
  }
  return origin;
}

/** `site` of the request in scope, as `i18n.origin` and `i18n.tags` receive it. */
function siteContext(): SiteKeyContext {
  return siteField() as SiteKeyContext;
}

/** The cache tags of the locale list, of the site in scope under `furin({ site })`. */
export function i18nTags({ tags }: FurinI18nOptions): readonly string[] {
  return typeof tags === "function" ? assertI18nTags(tags(siteContext())) : tags;
}

/** The tags every page of the mount carries whatever its site: the build's, the mount's. */
export function staticI18nTags({ tags }: FurinI18nOptions): readonly string[] {
  return typeof tags === "function" ? [] : tags;
}

/** A page route with the locale tags of the site in scope, when they depend on it. */
export function withSiteI18nTags<Route extends { tags?: string[] | undefined }>(
  instance: FurinInstance,
  route: Route
): Route {
  const options = i18nOptions(instance);
  return options === undefined || typeof options.tags !== "function"
    ? route
    : (withI18nTags([route], i18nTags(options))[0] as Route);
}

function publicOrigin(origin: string | undefined): string {
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const base = origin ?? (vercel ? `https://${vercel}` : undefined);
  return base === undefined ? "" : new URL(base).origin;
}

function assertLiveLocales(live: LiveLocales, { locales }: FurinI18nOptions): LiveLocales {
  const unknown = live.locales.find((locale) => !locales.includes(locale));
  if (unknown !== undefined) {
    throw new Error(
      `[furin] i18n.resolve() returned ${JSON.stringify(unknown)}, which i18n.locales does not list.`
    );
  }
  if (!live.locales.includes(live.defaultLocale)) {
    throw new Error(
      `[furin] i18n.resolve() returned the default locale ${JSON.stringify(live.defaultLocale)}, which is not live.`
    );
  }
  return { defaultLocale: live.defaultLocale, locales: [...live.locales] };
}

/** The live locales of an i18n mount, cached or from `i18n.resolve()`. */
export async function liveLocales(
  instance: FurinInstance,
  options: FurinI18nOptions
): Promise<LiveLocales> {
  const tags = i18nTags(options);
  const expireTags = i18nSlot(instance).binding?.expireTags;
  return await cachedTaggedValue(instance, {
    key: siteCacheKey("locales"),
    resolve: async () =>
      assertLiveLocales(await options.resolve((await siteFields()) as SiteContext), options),
    revalidate:
      options.revalidate === undefined || expireTags === undefined
        ? undefined
        : { changed: () => expireTags(tags).then(() => undefined), seconds: options.revalidate },
    // It may derive from the site's data: it expires with it.
    tags: [...tags, ...siteDataTags(instance)],
  });
}

/** `revalidateTag()`: drops the site data and locale lists of `instances` cached under one of `tags`. */
export async function expireMountData(
  instances: readonly FurinInstance[],
  tags: readonly string[]
): Promise<void> {
  const options = instances.flatMap((instance) => i18nOptions(instance) ?? []);
  // Per-site tags are only known per request: any tag may be one of them.
  const expired =
    options.some((option) => typeof option.tags === "function") || instances.some(hasSiteData)
      ? tags
      : tags.filter((tag) => options.some((option) => staticI18nTags(option).includes(tag)));
  if (expired.length > 0) {
    await expireTaggedValues(expired);
  }
}

export function runInLocaleScope<T>(scope: LocaleScope, fn: () => T): T {
  return localeStorage.run(scope, fn);
}

/**
 * Runs a render outside a page request (build prerender, SSG warmup, ISR
 * revalidation) in the scope of the locale its params name.
 */
export async function runInParamsLocaleScope<T>(
  params: { [key: string]: unknown },
  path: string,
  fn: () => Promise<T>
): Promise<T> {
  const instance = currentInstance();
  const options = i18nOptions(instance);
  const locale = localeOfParams(params);
  if (options === undefined || locale === undefined) {
    return fn();
  }
  const current = localeStorage.getStore();
  const live = current?.live ?? (await liveLocales(instance, options));
  return localeStorage.run({ live, locale, path: stripLocaleSegment(path) }, fn);
}

export function currentLocaleScope(): LocaleScope | undefined {
  return localeStorage.getStore();
}

/**
 * The `locale` field of a page's data: absent without i18n, so a page's data
 * stays plain JSON.
 */
export function localeField(params: unknown): { locale?: string } {
  const locale = localeOfParams(params);
  return locale === undefined ? {} : { locale };
}

/**
 * Locale of the page being rendered, read from its params. Without
 * `furin({ i18n })`, a `locale` param is a page param like any other.
 */
export function localeOfParams(params: unknown): string | undefined {
  if (i18nOptions(currentInstance()) === undefined) {
    return;
  }
  const value = (params as { [LOCALE_PARAM]?: unknown } | undefined)?.[LOCALE_PARAM];
  return typeof value === "string" ? value : undefined;
}

// `getLocale()` reads the render in scope: the SSG build renders several locales at once.
(globalThis as { [SERVER_LOCALE_READER]?: () => string | undefined })[SERVER_LOCALE_READER] = () =>
  localeStorage.getStore()?.locale;

/**
 * `<link rel="alternate" hreflang>` of the page in scope: one per live
 * locale, and `x-default` on its path without locale, which redirects to the
 * visitor's. Absolute on `i18n.origin`.
 */
export function localeAlternates(): { href: string; hrefLang: string; rel: string }[] {
  const scope = localeStorage.getStore();
  if (scope === undefined) {
    return [];
  }
  const instance = currentInstance();
  const option = i18nOptions(instance)?.origin;
  const origin = publicOrigin(
    typeof option === "function" ? assertOrigin(option(siteContext())) : option
  );
  return [
    ...scope.live.locales.map((locale) => ({
      href: `${origin}${physicalPath(instance.prefix, withLocaleSegment(scope.path, encodeURIComponent(locale)))}`,
      hrefLang: locale,
      rel: "alternate",
    })),
    {
      href: `${origin}${physicalPath(instance.prefix, scope.path)}`,
      hrefLang: "x-default",
      rel: "alternate",
    },
  ];
}

/** What a page request under an i18n mount turns into. */
export type LocaleGate =
  | { kind: "locale"; scope: LocaleScope }
  | { kind: "not-found"; scope: LocaleScope }
  | { kind: "redirect"; response: Response };

function cookieLocale(request: Request): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator !== -1 && part.slice(0, separator).trim() === LOCALE_COOKIE) {
      return decodeSegment(part.slice(separator + 1).trim());
    }
  }
}

/** `Accept-Language` languages by preference: `fr-CH, fr;q=0.9, en;q=0.8`. */
function acceptedLanguages(request: Request): string[] {
  return (request.headers.get("accept-language") ?? "")
    .split(",")
    .flatMap((entry, index) => {
      const [tag = "", ...parameters] = entry.trim().split(";");
      const quality = parameters
        .map((parameter) => parameter.trim())
        .find((parameter) => parameter.startsWith("q="));
      const q = quality === undefined ? 1 : Number(quality.slice(2));
      return tag === "" || tag === "*" || !(q > 0) ? [] : [{ index, q, tag: tag.toLowerCase() }];
    })
    .sort((left, right) => right.q - left.q || left.index - right.index)
    .map(({ tag }) => tag);
}

/** Cookie, then `Accept-Language` (exact tag, then its language), then the default. */
export function detectLocale(request: Request, live: LiveLocales): string {
  const cookie = cookieLocale(request);
  if (cookie !== undefined && live.locales.includes(cookie as Locale)) {
    return cookie;
  }
  const byLowercase = new Map(live.locales.map((locale) => [locale.toLowerCase(), locale]));
  for (const tag of acceptedLanguages(request)) {
    const match = byLowercase.get(tag) ?? byLowercase.get(tag.split("-")[0] ?? "");
    if (match !== undefined) {
      return match;
    }
  }
  return live.defaultLocale;
}

/** Varies on the visitor: never cached, by the CDN or the browser. */
function localeRedirect(location: string): Response {
  return new Response(null, {
    headers: {
      "cache-control": "private, no-store",
      location,
      vary: "Cookie, Accept-Language",
    },
    status: 307,
  });
}

/** Leading slashes but the last one, and trailing slashes. */
const OUTER_SLASHES = /^\/+(?=\/)|\/+$/g;

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The one spelling of a page path Elysia routes, so its guards see it: no
 * percent-encoded locale, empty leading segment or trailing slash.
 */
export function canonicalPagePath(
  options: FurinI18nOptions | undefined,
  logicalPath: string
): string {
  const path = logicalPath.replace(OUTER_SLASHES, "") || "/";
  const segment = firstSegment(path);
  const locale = decodeSegment(segment);
  return options?.locales.includes(locale as Locale)
    ? `/${locale}${path.slice(segment.length + 1)}`
    : path;
}

/**
 * The live locales, or `undefined` when `i18n.resolve()`, or the
 * `site.resolve()` it reads, calls `notFound()`: a `Host` that names no site.
 */
async function foundLocales(
  instance: FurinInstance,
  options: FurinI18nOptions
): Promise<LiveLocales | undefined> {
  try {
    return await liveLocales(instance, options);
  } catch (error) {
    if (isNotFoundError(error)) {
      return;
    }
    throw error;
  }
}

/**
 * Serves a page path of an i18n mount: under a live locale, as a 404 under an
 * offline one or when no site is found, or redirected under the visitor's
 * locale when its first segment is no locale at all.
 */
export async function gateLocale(
  instance: FurinInstance,
  options: FurinI18nOptions,
  request: Request,
  logicalPath: string
): Promise<LocaleGate> {
  const found = await foundLocales(instance, options);
  const live = found ?? { defaultLocale: options.locales[0] as Locale, locales: options.locales };
  const segment = decodeSegment(firstSegment(logicalPath));
  if (found?.locales.includes(segment as Locale)) {
    return {
      kind: "locale",
      scope: { live, locale: segment, path: stripLocaleSegment(logicalPath) },
    };
  }
  if (options.locales.includes(segment as Locale)) {
    return {
      kind: "not-found",
      scope: { live, locale: segment, path: stripLocaleSegment(logicalPath) },
    };
  }
  if (found === undefined) {
    // The 404 page speaks the visitor's language.
    return {
      kind: "not-found",
      scope: { live, locale: detectLocale(request, live), path: logicalPath },
    };
  }
  const { search } = new URL(request.url);
  const target = withLocaleSegment(logicalPath, detectLocale(request, live));
  return {
    kind: "redirect",
    response: localeRedirect(physicalPath(instance.prefix, target) + search),
  };
}

interface LocalizableRoute {
  layouts: readonly { path: string; pattern: string }[];
  pattern: string;
  tags?: string[] | undefined;
}

/** Every page of an i18n mount depends on the live locales: it carries their tags. */
export function withI18nTags<Route extends { tags?: string[] | undefined }>(
  routes: readonly Route[],
  tags: readonly string[]
): Route[] {
  return routes.map((route) => ({
    ...route,
    tags: [...new Set([...(route.tags ?? []), ...tags])],
  }));
}

/**
 * Page and layout patterns with the locale segment first, as an i18n mount
 * serves them, and the i18n cache tags on every page.
 */
export function localizeRoutes<Route extends LocalizableRoute>(
  routes: readonly Route[],
  tags: readonly string[]
): Route[] {
  return withI18nTags(routes, tags).map((route) => ({
    ...route,
    layouts: route.layouts.map((layout) => ({
      ...layout,
      pattern: localizePattern(layout.pattern),
    })),
    pattern: localizePattern(route.pattern),
  }));
}

/**
 * The first branch of every static path of the current mount: one per live
 * locale under `furin({ i18n })`, else a single empty one.
 */
export async function localeParamBranches(): Promise<{ [LOCALE_PARAM]?: string }[]> {
  const instance = currentInstance();
  const options = i18nOptions(instance);
  if (options === undefined) {
    return [{}];
  }
  const { locales } = currentLocaleScope()?.live ?? (await liveLocales(instance, options));
  return locales.map((locale) => ({ [LOCALE_PARAM]: locale }));
}

/** A page pattern of the current mount without its locale segment, if it has one. */
export function pagePattern(pattern: string): string {
  return i18nOptions(currentInstance()) === undefined ? pattern : delocalizePattern(pattern);
}
