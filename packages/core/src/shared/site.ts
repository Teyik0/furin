import type { Register } from "@teyik0/furin/routes";

/**
 * `site` of the loader contexts and of `i18n`'s callbacks under
 * `furin({ site })`, typed once the application registers it:
 * `declare module "@teyik0/furin/routes" { interface Register { site: string } }`.
 */
export type SiteContext = Register extends { site: infer Site extends string }
  ? { readonly site: Site }
  : NonNullable<unknown>;
