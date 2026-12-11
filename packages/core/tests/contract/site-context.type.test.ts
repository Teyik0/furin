// biome-ignore-all lint/suspicious/noUnusedExpressions: compile-time public contract assertions.
import { expectTypeOf, test } from "bun:test";
import type { FurinSiteOptions } from "../../src/furin.ts";
import type { SiteContextOf } from "../../src/shared/site.ts";

interface Store {
  id: string;
  locales: readonly string[];
}
declare function storeOf(host: string): Promise<Store>;

test("a registered site option types site and siteData from its own callbacks", () => {
  const shopSite = {
    key: (host) => host.toLowerCase(),
    resolve: ({ site }) => storeOf(site),
    tags: ({ site }) => [`host:${site}`],
  } satisfies FurinSiteOptions;

  expectTypeOf<SiteContextOf<{ site: typeof shopSite }>>().toEqualTypeOf<
    { readonly site: string } & { readonly siteData: Store }
  >();
});

test("a site option without resolve types site only", () => {
  const site = {
    key: (host): "shop-a" | "shop-b" => (host.startsWith("a.") ? "shop-a" : "shop-b"),
  } satisfies FurinSiteOptions;

  expectTypeOf<SiteContextOf<{ site: typeof site }>>().toEqualTypeOf<
    { readonly site: "shop-a" | "shop-b" } & NonNullable<unknown>
  >();
});

test("no registered site types no field", () => {
  expectTypeOf<SiteContextOf<NonNullable<unknown>>>().toEqualTypeOf<NonNullable<unknown>>();
});

test("resolve needs tags: data cached without them could never be refreshed", () => {
  const site = {
    key: (host: string) => host,
    resolve: () => storeOf("a"),
  };

  // @ts-expect-error tags is required with resolve
  site satisfies FurinSiteOptions;
});
