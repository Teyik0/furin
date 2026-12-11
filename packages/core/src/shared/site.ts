import type { Register } from "@teyik0/furin/routes";

/** `site` and `siteData` of a `Register` that registers its `furin({ site })` option. */
export type SiteContextOf<Registry> = Registry extends {
  site: infer Options extends { key: (host: string) => string };
}
  ? { readonly site: ReturnType<Options["key"]> } & (Options extends {
      resolve: (context: never) => Promise<infer Data>;
    }
      ? { readonly siteData: Data }
      : NonNullable<unknown>)
  : NonNullable<unknown>;

/**
 * `site` and `siteData` of the loader contexts and of `i18n.resolve()` under
 * `furin({ site })`, typed once the application registers the option:
 * `declare module "@teyik0/furin/routes" { interface Register { site: typeof shopSite } }`.
 */
export type SiteContext = SiteContextOf<Register>;

/** `site` of `i18n.origin` and `i18n.tags`, read before any site data. */
export type SiteKeyContext = Pick<SiteContext, keyof SiteContext & "site">;
