import { useSyncExternalStore } from "react";
import { type Locale, localeOfHref, SERVER_LOCALE_READER } from "../shared/i18n.ts";
import { useRouterStore } from "./router/context.ts";

type LocaleReader = () => string | undefined;

let browserLocale: LocaleReader | undefined;

/** Set by `RouterProvider`: the locale of the committed URL. */
export function setBrowserLocaleSource(read: LocaleReader): void {
  browserLocale = read;
}

/**
 * The locale of the page being rendered or loaded, outside React too (a
 * Paraglide `overwriteGetLocale(getLocale)`). Throws outside a page of a
 * `furin({ i18n })` mount: there is no locale to answer.
 */
export function getLocale(): Locale {
  const server = (globalThis as { [SERVER_LOCALE_READER]?: LocaleReader })[SERVER_LOCALE_READER];
  const locale = server?.() ?? browserLocale?.();
  if (locale === undefined) {
    throw new Error("[furin] getLocale() was called outside a page of a furin({ i18n }) mount.");
  }
  return locale as Locale;
}

/** The locale of the current page; re-renders when a navigation changes it. */
export function useLocale(): Locale {
  const store = useRouterStore();
  const read = () => localeOfHref(store.router.i18n, store.getCurrentHref());
  const locale = useSyncExternalStore(store.subscribe, read, read);
  if (locale === undefined) {
    throw new Error("[furin] useLocale() was called outside a page of a furin({ i18n }) mount.");
  }
  return locale as Locale;
}
