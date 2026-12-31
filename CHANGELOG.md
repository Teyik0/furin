# Changelog

All notable changes to Furin will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.9.0-alpha.24] — 2026-12-31

### Changed
- **Links inside a prefixed mount are checked against its own routes** — `RouteMap` now declares the routes of every mount, so an application whose only mounts are prefixed gets typed links too. Write their URLs with the prefix, `<Link to="/admin/users">`: the short form `/users` still works at runtime, but no longer type-checks there. Regenerate `furin-env.d.ts` with `furin typegen` or the development server.

### Fixed
- **Typed links to a prefixed mount** — `furin-env.d.ts` left the pages of `furin({ prefix: "/admin" })` out of `RouteMap`, so `<Link to="/admin">` was an unknown route and its `search` and `params` were untyped. Each mount now adds its URL patterns under its prefix, and its cache tags, in development, `furin build` and `furin typegen`. When two mounts declare the same URL, the entry goes to the most specific prefix, which serves it.
- **`useSearch()`, `getRouteApi()` and `cache.update()` take prefixed keys** — inside a prefixed mount, the generated key `/admin/users` threw or updated nothing, while `/users` worked. Both spellings now work, as in `<Link>`.
- **`useSearch()`, `getRouteApi()` and `cache.update()` under `furin({ i18n })`** — the generated key `/menu` threw or updated nothing, because the active route also carries the locale. It now names the page in every locale, as in `<Link>`.
- **An unmatched URL keeps the root layout when the root has a loader** — `GET /nope` rendered the root's `.notFound()` alone in the minimal document whenever the root had a `loader()` or `requestLoader()`, losing the header, footer and styles. The root's loaders now run first and the not-found renders inside the root layout, with the root `head()`, in the URL's locale. An ISR or SSG root loader goes through its segment cache, one entry per locale (and per value of a root `query` schema's params) for every unmatched URL, so bots do not run it for each address; a query that schema rejects keeps the minimal 404 without running it. A root `requestLoader()` runs per request, sent `no-store`. A root loader that fails or calls `notFound()`, or a root layout that fails to render, keeps the minimal 404 document, never a 500; its `redirect()` is answered. Missing files (`/x.png`), requests that accept no HTML and SPA data requests do not run the loaders. A page loader's `notFound()` without data now leaves the document's data as JSON (`__FURIN_DATA__`).

## [0.9.0-alpha.23] — 2026-12-31

### Added
- **`i18n.revalidate`** — `furin({ i18n: { revalidate: 60 } })` reads the locale list again once it is 60 seconds old, like an ISR page: the request is served the list known, and `resolve()` runs in the background, once at a time. A list that changed expires `i18n.tags`, as `revalidateTag()` would, so a locale added is served, a locale removed answers 404, and the pages linking to the old list go, from the CDN too when it has a purge hook; the new list is then stored, so no request calls `resolve()` again. A read that fails keeps the list known and is tried again a period later. Without it, only `i18n.tags` expire the list, as before.

### Fixed
- **`furin build` reads literal `i18n` locales without running the server entry** — with `furin({ i18n })`, the build evaluated the entry under `NODE_ENV=production` to find its mounts, so an entry that throws without a runtime variable failed the build. `locales: ["fr", "en"]` (also `as const` or `satisfies`) with literal `tags`, or `tags` given as a function, is now read from the source like `style`, `prefix` and `pagesDir`; any other value, a spread, a binding, a getter, a `__proto__` key or a `furin()` call under a condition still evaluates the entry. Elysia AOT still evaluates it under the shell's `NODE_ENV`, and so does the prerender of SSG and ISR pages, under `NODE_ENV=production`.
- **A PPR page regenerated into a 404 is no longer served** — an ISR page with a `requestLoader()` whose background regeneration called `notFound()` kept serving its old shell until `expire`. It now answers 404, until its loader finds the resource again; with a shared page cache, a regeneration longer than its 30-second lease leaves the shell to the next one. A regeneration that fails keeps the shell, as before; ISR documents already behaved this way.

## [0.9.0-alpha.22] — 2026-12-30

### Fixed
- **`bun dev` starts with thousands of modules** — recording a module's imports read the files of all its importers again, so a route that reaches a large generated folder, such as Paraglide's messages, could keep the server from starting. Saving a file that shares such a folder is faster too.
- **A source restored in development is picked up** — a file deleted then created again, with a request in between, left its importers failing until one of them was edited.
- **The root route's `.notFound()` and `.error()` survive hydration** — on an unknown URL, or when the document itself failed to render, the browser replaced the screen the server sent with Furin's built-in one. An unknown URL reached by a client navigation also uses the root's `.notFound()` rather than that of the current page's route group.

## [0.9.0-alpha.21] — 2026-12-30

### Added
- **`expire` for ISR** — `config({ mode: "isr", revalidate: 60, expire: 300 })` renders an entry 300 seconds old or more before the response, as Next.js's `cacheLife({ expire })` does, instead of serving it stale: a page nobody visited overnight no longer shows yesterday's render to its first visitor. From `revalidate` to `expire`, the entry is served while it renders in the background, as before. Concurrent requests wait for one render, across replicas sharing a page cache. An ISR layout's `expire` bounds the documents below it, and PPR shells follow it too. ISR responses then give CDNs a `stale-while-revalidate` that ends when the entry reaches `expire`, and Vercel receives `staleExpiration`, which its cache does not honor yet. `expire` must be greater than `revalidate`; without it, nothing changes.

## [0.9.0-alpha.20] — 2026-12-27

### Changed
- **BREAKING: Elysia `2.0.0-rc.13`** — Furin now requires Elysia `~2.0.0-rc.13`, whose array query params split commas in a repeated key too: `?tags=a&tags=b,c` gives `["a", "b", "c"]` (it was `["a", "b,c"]`). `bun dev`, `furin build` and client navigations read it the same way.
- **BREAKING: `@teyik0/furin/link` and `@teyik0/furin/client` export their public API only** — `Link`, `useRouter`, `useNavigate`, `RouterContext`, `applyRevalidateHeader` and the route types stay in `/link`. Internal helpers such as `fromCrossJSON`, `buildRouterTree`, `buildHref` or `DocumentProvider` are gone, as are `buildErrorElement` and `renderRootNotFound` from `@teyik0/furin`. Tests that render a component in a router import `RouterProvider`, `SSR_FALLBACK_ROUTER` and `parseDeferredNdjson` from `@teyik0/furin/client/internal`, which any release may change.
- **Experimental APIs are marked** — implementing a `SyncAdapter`, `redisSyncAdapter()` and `sync: { remote }` carry `@experimental` and may change in a minor release. See "API Stability" in the documentation introduction.
- **Apps created by `create-furin`** — `bun check` replaces the `tscheck` script, which only ran it.

### Security
- **Server code reached only by a loader leaves the browser bundle** — a route file that exported its loader function, or whose loader called helpers that call each other, shipped that code and its server imports to the browser. A binding only server stages use is now removed even when it is exported. A browser module that imports such an export fails the build: move the shared code to its own file.
- **Encoded page URLs go through the application's guards** — under `furin({ i18n })`, `/%66r/admin` rendered `/fr/admin` without running the `onBeforeHandle` guards of the parent Elysia application, and so did `/admin/` under `strictPath`. Both now redirect (308) to the canonical URL. `furin({ beforeHandle })` always ran.
- **A Sync replay returns what the response schema lets through** — replaying an `Idempotency-Key` returned the handler's raw value, with the fields the schema had removed from the first response. Answers stored before the upgrade keep them until they expire: after 24 hours with Furin's adapters, when yours decides with a custom one.

### Fixed
- **A Sync mutation settles as soon as its handler ends** — an application `onError` that answered first kept the key locked and its lease renewed forever; an `onAfterHandle` that returned a value did the same after a success. Both now release or complete the key.
- **A Sync replay goes through the application's response hooks** — a replay skipped what an `onAfterHandle` made of the first answer, such as an envelope around it. Hooks now receive the handler's value again, from a `mutation()` route too: with a response schema, a hook that changes the shape needs both shapes in it, and a class instance or a `Map` is sent as Elysia sends it on any route. A `Response`, or a value its schema encodes (`t.Date()`), is still replayed as stored.
- **`invalidate()` in a response hook** — it runs once the Sync mutation is recorded, too late to be part of it. It now throws in development, and is ignored in production, as after `mutation()`. Call it in the handler.
- **`revalidateTag()` during a first render reaches SSG, PPR and mixed-mode pages** — the render in flight was cached with the data it had read before the invalidation, forever for SSG. Only ISR documents were protected.
- **ISR pages that answer 404 or redirect no longer queue behind a shared page cache** — concurrent requests rendered such a page one at a time, each waiting for the previous one, for up to 30 seconds. Once a render stores nothing, the waiting requests render at once.
- **Site data and live locales follow `revalidateTag()` on every replica** — with a shared `pageCache`, only the replica that ran it dropped `site.resolve()` and `i18n.resolve()` results. The others kept the old ones, and rendered pages from them into the shared cache. Both are now stored in that cache, next to the pages.
- **`static.outDir` no longer erases sources** — `"src"` or `"public"` deleted the application's own files. The build now refuses a directory that overlaps `pagesDir` or `public/`, or that is neither empty nor a previous export. A previous export is replaced whole, with any file added to it since.
- **Static export of `café` or `hello world`** — files were named after the percent-encoded URL, which static hosts decode before their lookup: those pages answered 404. A parameter holding an encoded `/` now fails the export, since no file can serve it.
- **A failed background refresh keeps the page** — after a mutation, an automatic refresh that met a network error, or a proxy's error page, reloaded the document, and lost unsaved form input. The page now stays as it is, and `router.refresh()` rejects. An answer that is not the page, such as a guard's `401` or a login redirect, still loads the document.
- **Scroll position on reload and through pending screens** — reloading a page went back to its top, as did Back to a page that a pending screen had replaced.
- **Skip links move focus** — the browser now follows a fragment of the current page itself, so focus and `:target` move with the scroll. A refresh also keeps the fragment in the URL.
- **Imports the browser build trims** — a comment between the names, or a default import next to a namespace, could leave invalid syntax.
- **`bun run fix` on a new app** — `create-furin` pins the Biome and Ultracite versions its templates are linted with. A caret range installed a Biome release that dropped a rule Ultracite names, so the command failed on every new app; the templates also pass their own linter now.
- **Desktop start on a slow Windows machine** — securing the native instance directory waits up to 30 seconds for PowerShell, instead of failing the launch after 5.

## [0.9.0-alpha.19] — 2026-12-26

### Fixed
- **Elysia routes under `furin({ i18n })`** — an `.all()` route is no longer answered by a page of the same shape: with a page `/products`, `GET /api/products` was redirected to `/en/api/products` instead of reaching `.all("/api/*")`. Pages are now registered under each locale of `i18n.locales` rather than `/:locale`. A URL without a locale also redirects when the application handles `NotFound` itself.

## [0.9.0-alpha.18] — 2026-12-20

### Added
- **Ahead-of-time executables** — `bun.compile` accepts `{ mode: "server" | "embed", aot?: boolean, trim?: boolean }` next to the `"server"` and `"embed"` short forms. `aot` compiles the server to machine code, without a JIT, and `trim` removes the Bun and Node.js APIs the application never uses. Both are off by default and need Bun 1.5 at build time; an older Bun fails the build. `--compile` still selects the mode alone.

### Fixed
- **Builds on Bun 1.5** — route modules are evaluated once during a build. Bun 1.5 keeps the query of a `file:` URL passed to `import()`, so a page's imports ran twice and resource tracking missed it.

## [0.9.0-alpha.17] — 2026-12-17

### Fixed
- **Client navigations and reads of another API base** — when the server client and the browser client use different bases (an internal API URL and `/api`), a client navigation now refreshes the `useQuery` and `useInfiniteQuery` data the browser already had. The newer loader data was dropped and nothing fetched it again. A read the browser last loaded with its own GET fetches again instead, since another API may use the same path.
- **Reused proxy connections during a drain on Bun** — after `SIGTERM`, every response carries `Connection: close`, so a proxy that keeps its connections (cloudflared, nginx) opens the next ones on the new release. They used to stay open until the server cut them at the end of the pre-stop delay, with the requests they carried.

## [0.9.0-alpha.16] — 2026-12-16

### Added
- **`SOCKET_PATH` on Bun** — `server.js` and compiled executables listen on a Unix socket when `SOCKET_PATH` is set, in place of `PORT` and of the `port` and `hostname` the app declares, with the same health endpoints and graceful shutdown. `startProductionServer()` accepts `unix` instead of `port`. An existing socket file is never deleted: the start fails with `EADDRINUSE`.

### Fixed
- **`/_client/*` cache lifetime on Bun** — hashed client assets served from disk now send `Cache-Control: public, max-age=31536000, immutable` only. The static plugin used to append its own `public, max-age=86400`, so browsers and CDNs received two contradictory lifetimes.
- **Stale client navigations after `revalidateTag()`** — ISR responses no longer send `stale-while-revalidate` to the browser: Chromium applied it to `fetch()`, so a client navigation could show invalidated data for up to `revalidate` seconds. `Cache-Control` is now `public, max-age=0, must-revalidate, s-maxage=N`, and `CDN-Cache-Control` carries `stale-while-revalidate` for shared caches. A hook that makes an ISR response private must override both headers. Responses on Vercel are unchanged.
- **`notFound()` in `i18n.resolve()`** — a `Host` that names no site now answers `404` with the root not-found page, uncached, in the URL's locale or the visitor's. It answered `500`, as did `notFound()` in `site.resolve()` under `furin({ i18n })`.

## [0.9.0-alpha.15] — 2026-12-11

### Fixed
- **i18n locale lists of applications on one prefix** — two applications mounted on the same prefix (two Elysia apps in one process) no longer share their cached locale list: its runtime cache key now holds the mount's `pagesDir`.

### Changed
- **`furin({ site })` takes an object** — `site: { key: (host) => string }` replaces `site: (host) => string`. Register the option itself, `Register { site: typeof shopSite }`, instead of `site: string`: `site` keeps the return type of `key`. `i18n.origin` and `i18n.tags` still receive `{ site }`.

### Added
- **Site data** — `site.resolve({ site })` reads a site's data, such as its shop, once per site; `i18n.resolve()`, every loader and `requestLoader()` read it as `siteData`, typed from `resolve`'s return type. One request resolves it at most once, concurrent requests share one call, and the runtime cache keeps it under `site.tags({ site })`, which must list at least one tag. Every page and the i18n locale list of the site carry those tags: `revalidateTag()` of one resolves the data again, re-renders the site's cached pages and resolves its locales again. A running resolution is dropped only by an expiry of its own tags.

## [0.9.0-alpha.14] — 2026-12-11

### Added
- **`furin({ site })`: several sites, one deployment** — `site: (host) => string` maps the request's `Host` to its site, such as one shop per domain. Every cache of the mount keeps one entry per site: ISR and SSG pages, their navigation data, PPR shells and mixed public segments, the shared `pageCache` and the i18n locale list. Loaders and `requestLoader()` read `site`, cached ones included (register `site: string` in `Register` to type it). `revalidatePath()` drops a path for every site. A site mount prerenders nothing at build time or at startup: its pages render on demand, once per site. The Vercel adapter emits no Prerender Function for it, since Vercel keys prerenders on the path alone: its server function and the CDN, which keys on the host, cache its pages. `--target static` rejects it. An `apps` entry of `furin.config.ts` declares it with `site: true`.
- **Per-site i18n** — `i18n.resolve`, `i18n.origin` and `i18n.tags` receive `{ site }`: each site resolves its own live locales, links its hreflang alternates on its own origin, and tags its pages with its own tags, so `revalidateTag("locales:shop-a.com")` re-resolves one site only. `origin` and `tags` also accept a function; the string and array forms are unchanged.

## [0.9.0-alpha.13] — 2026-12-10

### Fixed
- **Discriminated-union loader data** — a loader that returns a discriminated union (`{ kind: "BUNDLE"; pack } | { kind: "SINGLE"; comments }`) keeps it in `.head()`, `.page()` and `.layout()`, and in the routes that inherit it as parent data: `props.kind === "BUNDLE"` narrows `props.pack`. Only the keys shared by every variant were kept before. A child loader key that conflicts with the parent's union is still reported.
- **Cached public segments and another API base** — when an ISR page under an SSR layout is served from its segment cache, its query seeds keep their `path`. A browser client on another base than the server client (an internal API URL) adopts the seed again, instead of requesting the read after hydration (a `useInfiniteQuery`'s first page). A session-bound read still never travels in a public page: no session, no body, no path.

## [0.9.0-alpha.12] — 2026-12-10

### Changed
- **Public live reads** — a `.live()` GET read without a session is now a live query identified by its URL: a GET under `furinInvalidate()`, or a signed-out read under `furinSync()`. Its `x-furin-query` identity has no `session` (`QueryReadIdentity.session` is now optional). A loader that reads it (SSR, ISR) hands it to the browser, so `useQuery` and `useInfiniteQuery` resume the rendered page without requesting it again, and an invalidation of its tags refreshes it.

### Fixed
- **Session-bound reads in public pages** — a page cached for every visitor (ISR, SSG, a cached public segment) no longer carries a session-bound read: no seed with its session or body, no `useQuery` handoff, no server markup from it. Its tags stay, so an invalidation still purges the page.
- **`.live()` reads in a `defer()` field** — the streamed SSR document now carries the field's queries, so an invalidation refreshes the deferred data. Only client navigations carried them before.
- **Sync event stream on Bun** — the SSE stream sends a heartbeat every 5 seconds, under `Bun.serve`'s default 10-second `idleTimeout`, which used to reset it about every 10 seconds (and surface as an `ECONNRESET` through a fetch proxy).
- **Signed-out visitors and Sync** — a `401` on the first `HEAD` of the Sync event stream no longer clears the query store nor starts a catch-up (`GET /changes` → `401` and a `sync_catch_up_failed` warning). The store is still cleared when a session that was valid ends.

## [0.9.0-alpha.11] — 2026-12-09

### Fixed
- **`furin({ i18n })` language switch with the React Compiler** — a client navigation that changes the locale (`<Link locale>`, `navigate({ locale })`) now remounts the page and its layouts. A component whose output depends only on a message reading `getLocale()` (Paraglide) used to keep the old language in production builds, where the React Compiler memoizes it. Component state is reset on a language switch, as Paraglide's `setLocale()` reload does. The destination page keeps only its own route stylesheets.

## [0.9.0-alpha.10] — 2026-12-09

### Fixed
- **`furin({ i18n })` production hydration** — `furin build` (bun and vercel targets) now builds the client bundle with the i18n mount's locale handling. A page calling `getLocale()` no longer throws while hydrating, and `<Link>` and `navigate()` keep the locale in the browser.
- **`furin typegen` declares `i18n.tags`** — a tag listed only in `furin({ i18n: { tags } })` is now a key of `FurinCacheTags`, so `revalidateTag("locales")` type-checks.
- **A failing `i18n.resolve()` no longer fails `furin build`** — when the locale source is unreachable at build time (no API in CI), the build prints one warning and prerenders nothing for that mount, as it does for a page whose loader fails. Its pages render on demand, and `resolve()` runs again at request time.

## [0.9.0-alpha.9] — 2026-12-08

### Added
- **Routing i18n** — `furin({ i18n: { locales, resolve, tags, origin } })` puts the locale in front of every page URL (`/fr/cart`); API routes are untouched. `locales` lists every locale the app can serve; `resolve()` returns the live ones and the default, cached in the runtime cache under `tags`, so one `revalidateTag()` takes a locale online or offline and purges the cached pages, CDN included. A URL without a locale redirects (`307`, never cached) to the visitor's locale: cookie, then `Accept-Language`, then the default. A listed locale that is offline answers an uncached `404`. SSG and ISR pages render once per live locale, `staticParams()` receives `params.locale`, and on Vercel only the listed locales reach prerenders. Loaders, `head()` and components get `locale`; `getLocale()` (server and browser, e.g. Paraglide's `overwriteGetLocale`) and `useLocale()` read it; `<Link>` and `navigate()` keep it, and their `locale` prop switches it. `<HeadContent />` adds `hreflang` alternates and `x-default`, absolute on `i18n.origin`, which defaults to Vercel's production domain like Next.js's `metadataBase`. Register `locale` on `Register` to type it as a union. A static export (`--target static`) rejects `i18n`.

### Changed
- **BREAKING: Elysia `2.0.0-rc.7`** — Furin now requires Elysia `2.0.0-rc.7`. A named path param that Elysia matches keeps an encoded slash: `/item/a%2Fb` gives `params.id === "a%2Fb"` (it was `"a/b"`). Other escapes are still decoded (`caf%C3%A9` gives `"café"`). Catch-all params and routes Furin matches itself (a root catch-all, prerendering) follow the same rule. A raw `"a/b"` given to `staticParams()`, `invalidate()` or `invalidateSync()` still matches the request for `/item/a%2Fb`.
- **Loader data uses `seroval` `~1.8.6`** — the decoder now rejects a payload whose regular expressions hold more than 32 Unicode property escapes (`\p{…}`) in total, which bounds the work a hostile payload can force on the browser. Return such patterns as strings and build the `RegExp` in the component.
- **`@teyik0/furin-electrobun` requires `electrobun` `~2.0.8`** — Electrobun 2.0.8 keeps `httpOnly` and `sameSite: "strict"` on macOS session cookies ([electrobun#589](https://github.com/blackboardsh/electrobun/issues/589)). Desktop preparation rejects older releases instead of the TLS window refusing to open at launch.

### Fixed
- **Vercel production prerender errors** — a loader that fails while `furin build --target vercel` prerenders a page now shows its error instead of a generic failure.

## [0.9.0-alpha.8] — 2026-12-06

### Added
- **`<Await fallback>`** — `Await` owns its Suspense boundary when given a `fallback`. Mounted after a client navigation, it reveals a deferred value as soon as it resolves, instead of after React's 300 ms Suspense reveal delay. While a re-run loader's promise is pending, it keeps the previous value; the render function's new second argument, `stale`, is `true` meanwhile. SSR streaming and hydration are unchanged. Without `fallback`, `Await` still uses your own `<Suspense>`.

### Changed
- **BREAKING: `loaderDeps` removed** — Furin now records the query params a page's loaders, layout loaders and `head()`s read on the server and sends them with the page. A client navigation that changes only params none of them read keeps the page in place (no request), as `loaderDeps` did, without declaring anything. Remove `loaderDeps` from `config()`. Read params from `query` one by one: spreading or listing the query makes the page depend on every param, and `structuredClone(query)` throws. Search read from `request.url` or from a value an Elysia `derive` computes is not tracked. With a `t.Object()` query schema, only declared params are listed. Pages whose chain has a `requestLoader()` reload on any search change, and a layout with `staleTime` is kept unless a query param its own loader read changed.

### Fixed
- **`Await` imported from `@teyik0/furin` outside a route file** — the client build now resolves an import from the package root to `@teyik0/furin/client` in any module, not only in route files, when every imported name is a client export. Before, such a module (for example a shared component importing `Await`) broke `furin build` while `bun dev` ran it.
- **`elysia` in the client build** — a module shared with the browser that imports `Elysia` (or any other server-only export of `elysia`, such as `file` or `redirect`) now builds with `furin build`, as it already ran in `bun dev`. In the browser those exports throw when called or instantiated; `t` and the error helpers stay real.

## [0.9.0-alpha.7] — 2026-12-05

### Added
- **`head()` on layouts and the root route** — heads merge from the root to the page: the deepest segment wins the title, a `meta` key (`name`, `property`, `httpEquiv`, `charSet`) and singleton links (`canonical`, icons, `manifest`); other links, and `meta` entries with `tagName: "link"`, are keyed by `rel` and `href`; scripts and styles are concatenated. Error and not-found screens, including the 404 of an unmatched URL, keep the heads of the segments above the failure. An app with heads on pages only renders the same bytes as before.
- **Layout `staleTime`** — `config({ staleTime: ms })` on an SSR layout or the root route lets client navigations keep that layout's data instead of running its loader again; the server skips the loader and does not serialize the data. Guards and `beforeHandle` still run, any invalidation reloads the layout, and `requestLoader` always runs. A layout whose data a `head()` reads still loads on that navigation; a layout with a static `head()` stays kept. Without `staleTime` nothing changes.
- **`dynamicParams: false`** — on an SSG or ISR page with `staticParams()`, a param value `staticParams()` did not return answers `404` through the nearest `.notFound()`, without running loaders or writing a cache entry. On Vercel such a route gets a Prerender Function for each known path only; other URLs get an uncached `404` from the Bun Function.
- **`knownPagePaths()`** — lists every static page and every `staticParams()` path of each mount, under its prefix, for a sitemap served from an Elysia route (recipe in the Head & SEO docs).
- **OpenTelemetry tracing** — with `@opentelemetry/api` installed (optional peer), loaders, document renders, ISR page-cache reads (`furin.cache`: hit, stale or miss) and ISR regenerations are spans under the request span of `@elysia/opentelemetry`. A background ISR regeneration runs in its own trace, linked to the request that served the stale page.
- **`assertReady()` on Sync adapters** — PostgreSQL, SQLite, Redis, Prisma and Drizzle adapters reject at boot when the journal is not migrated or not writable, naming what is missing.
- **`furin migrate`** — `furin migrate --style nextjs|tanstack` converts a Furin 0.8 pages directory: it renames route files, rewrites `defineRoute` ids and the relative imports the moves broke, and lists what it left to do by hand. `--dry-run` prints the plan; a dirty git work tree is refused without `--force`.
- **Docs** — new Testing and Migrating pages, and the comparison with Next.js and TanStack Start rewritten by capability.
- **Page guard** — `furin({ beforeHandle })` runs before every page document and navigation data request of a mount (root catch-all pages and `HEAD` included), before any loader and before the page cache, also when the page's params or query fail validation, and never for Furin's assets or endpoints. Return `redirect()` or `status()` to answer instead. A layout loader is not a guard: loaders of a route chain run in parallel.
- **Typed loader context** — SSR loaders and `beforeHandle` see the registered Elysia app's decorators, store and `derive`/`resolve` fields as types. A layout field that would shadow a context key is a compile error.
- **CSRF protection** — `furinCsrf({ allowedOrigins, filter })` is exported to protect your own cookie-authenticated routes.
- **Plugin phases** — `{ ...plugin, phases: ["client" | "rsc" | "runtime" | "server"] }` in `furin.config.ts` names the builds a plugin runs in. Config plugins now also register for the dev server's own imports, so an MDX plugin is declared once.
- **Route announcer** — after a client navigation a visually hidden live region announces the new title (else the first `h1`, else the path) to screen readers.
- **RSC `cache`** — `cache` from `@teyik0/furin/rsc` dedupes within a request. `renderServerComponent()` and `createCompositeComponent()` accept `{ signal }`.
- **Desktop browser sessions** — `desktop.browser.open()` and the `furin dev` link give the system browser its own session (30 minutes idle, ended when the app quits) instead of the webview's cookie; `DesktopBackend.createBrowserUrl()` mints such a link.
- **Scaffolded apps** — `create-furin` templates ship root `.error()` / `.notFound()` boundaries and a `bun test` smoke test.
- **Remote sync** — `furin({ sync: { remote: "/api/_furin/sync" } })` lets a Furin app follow a Sync runtime that lives in a separate Elysia API: the app holds no adapter, database URL or sync secret. On the API, `furinSyncStream(sync)` from `@teyik0/furin/sync` serves `HEAD|GET <sync.path>/events` (Server-Sent Events) and `GET <sync.path>/changes`, authenticated by `sync.principal` (`401` when signed out). Browsers open the stream and catch up from the API's journal, so a write made outside the tab (AI tool, MCP client, webhook, another user) refreshes `.live` queries. `remote` is a path from the app origin (through a same-origin proxy) or an absolute URL read with credentials, for origins listed in `furinSyncStream(sync, { origins })`; the API's session cookie must reach it (`SameSite=None; Secure` when the app and API are on different sites). `{ transport: "poll", interval }` reads `/changes` periodically instead of holding a stream. Development diagnostics and DevTools keep the app's own `/_furin/events` connection.
- **Server-rendered live reads** — a `useQuery` / `useInfiniteQuery` that reads what a loader of the same request read (`defer()` and `requestLoader` fields included) renders that data in the HTML, and each read the server UI consumed is handed to the browser in a `<script type="application/json" data-furin-queries>` block, so hydration does not fetch it again. The browser adopts a handoff by path and query under its client base (`API_URL` on the server, `/api` in the browser). A loader read that forwards the page request's own cookie shares the browser's default read identity, provided the browser sends that cookie with its own API read (same-origin, or cross-origin with a matching cookie scope and `credentials: "include"`); reads with other credentials stay private.

### Changed
- **Boundaries are route methods in both routing styles (breaking)** — a Next.js-style app now declares `.error()`, `.notFound()` and `.pending(Component, { ms, minMs })` on its routes, exactly as a TanStack-style app does; `error.tsx`, `not-found.tsx` and `loading.tsx` are no longer conventions and fail the scan with the method that replaces them. A boundary renders in place of its route, inside the parent layout: declare the app-wide ones on the root `layout.tsx`; to keep a layout on screen when one of its pages fails (the scope of a directory's `error.tsx`), declare the boundary on the page. The migration table is in the Error Handling docs page.
- **Bun-only package (breaking)** — server subpaths no longer ship bundled JS in `dist`: Bun loads `src`, and `dist` keeps the type declarations and the browser build (4.8 MB to 1.6 MB). `typescript` (`^7.0.2`) and `@vercel/functions` are optional peers: install `typescript` to use `requestLoader`, and `@vercel/functions` to use the Vercel adapter. The Elysia peer is `~2.0.0-rc.1`.
- **CSRF check on by default (breaking)** — `furinInvalidate()` and Sync mutations run `furinCsrf()`: an unsafe browser request from another origin is refused with `403`. A cross-origin caller needs `csrf: { allowedOrigins }`; `csrf: false` turns the check off. A browser that sends `Sec-Fetch-Site` is judged by it, so an `http:` page of the same host or a forged `X-Forwarded-Host` does not pass; `Origin` is compared with the host only without that header.
- **Invalid page input renders a boundary (breaking)** — invalid route params render the nearest not-found boundary with `404`, and an invalid query renders the error boundary with `400`, in documents and navigation data. Both used to return a raw `422` problem document.
- **Unsupported conventions fail the route scan (breaking)** — the Next.js style rejects parallel routes, intercepting routes, `template`, `default`, `global-error`, `forbidden`, `unauthorized` and metadata files; the TanStack style rejects brace prefix/suffix params and `.lazy` files. Each error names the Furin equivalent. A param name repeated in one path, and a param declared differently by a page and its layout, are errors in both styles. `%5Fname` folders serve `/_name`, and `$param_` un-nests and keeps its param name.
- **RSC build output (breaking)** — `furin build` no longer writes `rsc/` or `rscManifestPath`; production registers whole client modules as dev does. Composite props other than `children` must be render functions or components (types, and a dev error). RSC requires React 19.0.9, 19.1.10, 19.2.9, 19.3.1 or later, checked in dev, `furin build` and static export.
- **`furin dev` binds to `127.0.0.1`** — `--host` changes it (for example `0.0.0.0` to test from a phone). Development error details are only sent to the local machine.
- **Public files at `/public/<file>` on every target** — static exports and Vercel output serve `public/` at the URL the Bun server uses; the former root URLs still work.
- **`Cache-Tag` format** — cached page responses carry the physical path plus the route and query tags their render read; `Vercel-Cache-Tag` includes query tags. Commas in a path are encoded, so `/tags/rock,roll` is one tag. An `x-furin-revalidate` header over 2 KB collapses to a layout refresh. A custom `PageCacheAdapter.commit` may receive tags discovered during the render.
- **Sync connection cap** — the 100-connection cap applies in development only (10 per peer stays), and event-stream reconnects are jittered.
- **Desktop environment variables** — a packaged desktop app ignores `FURIN_DESKTOP_DEV`, `FURIN_DESKTOP_CHANNEL` and `FURIN_NATIVE_TEST_SCRIPT`; `FURIN_RESTART_DATA_DIR` is removed. The `furin dev` browser link expires after one minute (Enter mints a new one).
- **Development warning** — a loader that calls `notFound()` with no `.notFound()` boundary on its route or above it logs one warning per route file.
- **`create-furin` installs the Furin release it was built with** instead of the registry's `latest` tag, and scaffolds with TypeScript 7.

### Fixed
- **`HEAD` requests** answer on every page, in dev and production (they returned `404`).
- **Server code in the browser bundle** — a top-level binding or class that only a server stage used is dropped even when its initializer has side effects (`const stripe = makeStripe()`), and a page parameter named like a server import no longer keeps that import.
- **A rejected `defer()` promise** that settles before Furin reads it no longer crashes the server.
- **SSG warm-up** no longer caches a dynamic route's page under a path another route owns.
- **Loader context shadowing** — a loader that reads a context key an ancestor loader also returns with a different value fails with an error naming the field, instead of silently receiving the wrong value.
- **Errors after the shell** are logged on the request logger and their digest reaches the client, for SSR, SSG/ISR and not-found renders.
- **`head().styles`** content is escaped like `head().scripts`.
- **A throwing `head()`** on an error or not-found screen, or on a navigation data request, is a warning on the request log instead of being dropped in silence.
- **`defer()` with Sync live reads** — a document that streams a deferred value renders `useQuery` on the server with the loader's live read; it rendered empty, then differed from the hydrated markup.
- **A malformed hydration payload** is logged as `hydrate_failed` and reported to the dev overlay instead of failing in silence.
- **Graceful shutdown** — a `SIGINT` during a `SIGTERM` shutdown skips the rest of the pre-stop delay.
- **In-memory ISR** honours `revalidateTag` called during a first render; concurrent cold requests share one render, and wait at most 30 s on a render that hangs.
- **Shared page cache** — ISR, SSG, PPR and mixed renders are stored on their first pass with the tags they read; cache calls are bounded (250 ms, with a circuit breaker) and a Redis client that gave up reconnecting is reconnected; Redis path invalidation costs in proportion to its matches.
- **Sync** — a write by another principal invalidates only the matching queries and refreshes the root layout at most once per second; SSR pages resume catch-up from their render cursor instead of the start of the journal (a page waits at most 2 s for that cursor, then renders without it and the browser replays from the start); a throwing `principal()` no longer fails the response; PostgreSQL lease renewal no longer blocks, and the journal is pruned every 100 commits.
- **Browser events and Sync behind a TLS-terminating proxy** accept the origin through `X-Forwarded-Host`.
- **`/_furin/ingest`** refuses cross-site (`403`) and non-JSON (`415`) bodies and logs each event of a batch.
- **Client navigation** — same-page hash links and fragment history entries commit in place; navigating to the current URL replaces the history entry; a stalled route stylesheet no longer holds a navigation (3 s); the pending screen of a segment being entered shows; prefetched redirects are not cached.
- **Mount-prefixed paths** — `<Link>`, `navigate` and prefetch accept a path already under the mount's prefix instead of prefixing it twice.
- **`<Link>`** keeps a `mailto:` href and an absolute URL with an uppercase scheme (it rendered `#` or prefixed `basePath`), and an `href` returned by `activeProps` or `inactiveProps` no longer replaces the computed one.
- **`useSearch()`** returns the requested search at once, to every reader, until the page commits or the navigation fails.
- **Built-in error and 404 screens** stay inside the app's layouts instead of painting the whole viewport.
- **RSC** — `use()` and `useId()` imported from `react` work inside server components; the build fails loudly when the Flight patch no longer matches.
- **HMR** — a component remounts when one of its custom hooks changes its own hooks; a layout or root `head`, `pending` or `staleTime` edit applies on the next request; nested catch-all pages run their parent's Elysia hooks in dev.
- **`furin dev` process handling** — the dev worker exits when its CLI dies, and `SIGINT` stops the server at once.
- **Typegen without runtime env** — `furin build` and `furin typegen` read literal `furin()` mounts without evaluating the server entry.
- **Desktop** — one session bootstrap, redeemed on the app origin, closes an open redirect in the development bootstrap.
- **Per-route CSS in production builds** — CSS imported by a layout, page or boundary was linked on every page: Bun's entry CSS bundle holds every stylesheet reachable through the routes' `import()`, and the template linked all CSS outputs. It also leaked into `<link rel="modulepreload">`, because a module's CSS bundle reports the same `entryPoint` as its JS chunk and replaced it, so that layout's JS was never preloaded. Every page now links the CSS the root layout imports, plus the stylesheets of the layouts, page and boundaries it renders; module preloads only list JS chunks; and a client navigation loads the target route's stylesheets before committing, then applies them and turns off those of the routes it left. Applies to the Bun, package and static targets; development is unchanged.

### Performance
- SSR streams React's bytes without an HTML rewrite pass (the pass cost about 45% of React's own render time on a 286 KB page); a shared PPR cache hit decodes its data once; the build-time SSG snapshot renders four pages at a time.
- An ancestor loader field waits only for the layouts that can return it (production builds infer each layout loader's keys when TypeScript is installed).
- Route schemas are merged once per route chain instead of per request.
- `furin build` records each page's `staticParams()` result next to the server bundle, and the production server reads it for the startup warm-up, `dynamicParams` and `knownPagePaths()` instead of calling `staticParams()` again: a path published after the build is known from the next build, as in Next.js. The build therefore calls `staticParams()` for every page that declares it, and fails if one throws.
- The route tree re-renders only when its own seeded query data changes, not on every Query Store publish.
- A dev save scans the pages tree once (it was about six times), re-reads only the modules that changed and rediscovers client boundaries only when the change can affect them. `furin build` skips HMR signatures.
- RSC slot resolution no longer grows quadratically with depth, and Flight payloads are decoded only when something renders them.
- Redis Sync and the Redis page cache run their scripts with `EVALSHA`.

### Security
- Every GitHub Action is pinned to a commit SHA, and npm publishing runs in the `Production` environment.

## [0.9.0-alpha.6] — 2026-11-28

### Fixed
- **Vercel: dynamic routes 404 next to PPR prerenders** — a PPR prerender chained its resume to `__server`, and Vercel stops routing to an output that a `chain` targets, so every request sent to the Bun function (SSR pages, `?_furin=data`, API routes, the catch-all) returned `NOT_FOUND` from the edge as soon as one PPR page existed. Each PPR prerender now resumes on its own output path, as Next.js does.

## [0.9.0-alpha.5] — 2026-11-26

### Added
- **`loaderDeps`** — `defineRoute(...).config({ query, loaderDeps: ({ edit: _, ...deps }) => deps })` declares the part of a page's validated query its loaders read. A client navigation to the same path whose dependencies deep-equal the rendered page's commits the URL and search in place: no request, no `isNavigating`, `replace`/push respected, and `useSearch()` and the `query` prop update. Back/forward between such entries are in place, and a cached page of another search with the same dependencies is reused on return and on prefetch. Loaders keep the full query; documents, reloads and `router.refresh()` always run them. Page routes only: a layout config declaring it is a type error. It needs the destination's typed search (`<Link search>`, `navigate({ to, search })`, `useSearch()` setters); href strings with their own query load normally.
- **Per-route pending screens** — `.pending(Component, { ms, minMs })` on pages and layouts (TanStack style) or a `loading.tsx` file with optional `pendingMs` / `pendingMinMs` exports (Next.js style) shows a screen while a client navigation outlasts its delay, counted from the navigation start. It renders at the first changing segment and keeps the shared layouts mounted; it never shows on the server, on `router.refresh()` or on HMR refreshes.
- **`shallow` navigation** — `navigate({ to, search, shallow: true })`, `<Link shallow>` and `setSearch(patch, { shallow: true })` commit a same-path search change in place regardless of `loaderDeps`; another path navigates normally. Back/forward load the page again unless the route's `loaderDeps` say the change does not matter; browser reloads always run loaders.

### Fixed
- **Elysia error helpers in browser code** — a module shared with the client that imported `problem`, `status` or an Elysia error class from `elysia` failed the client build because the browser stub only exported `t`. The stub now re-exports Elysia's public error API from the browser-safe `elysia/error`.

### Changed
- In-place commits keep the scroll position unless `resetScroll` or a hash asks for a scroll. `<Link>` no longer forces `resetScroll: true` (normal navigations still scroll by default).

## [0.9.0-alpha.4] — 2026-11-26

### Added
- **`useInfiniteQuery`** — `useInfiniteQuery((index) => api.products.get.live({ query: { skip: index * size, take: size } }), { next: (last) => last.length === size })` from `@teyik0/furin/client` shows a growing list of pages. Each page is an ordinary live query, so a sync invalidation (a synced mutation's response, a sync broadcast) refetches every loaded page and keeps their number, a new page 0 URL (changed filters) restarts the list, late responses are discarded, a page 0 that the loader reads with `.live()` (only `query` options) and returns whole hydrates without a browser GET, and `fetchNext` retries a failed page. Types are inferred from the Eden response. Pages are addressed by index (offset pagination); `router.refresh()` reloads loaders only and does not refresh later pages.

### Fixed
- **Shared modules keep one identity across dev route refreshes** — a route refresh gave unchanged shared modules (such as a React context module) a new `?t=` version for some importers only, so a provider and its consumers saw two context objects (`useTheme must be used inside ThemeProvider`) until a server restart. Source versions now advance only when a file or one of its recorded dependencies changes.

## [0.9.0-alpha.3] — 2026-11-26

### Added
- **Desktop `onOpen` hook** — `desktopApp({ onOpen(event) { ... } })` (or the factory form `desktopApp(({ services }) => ({ onOpen }))`) receives URL-scheme and file-association opens on the backend as `{ type: "url", url }` or `{ type: "file", path }`. It gets the cold-start input, inputs forwarded by a second instance and the SDK's own `open-url` events (macOS deep links into a running app), each once, in order, after every `.onStart()` hook. Events that arrive earlier are queued. Builds call it in-process. `furin dev` forwards events from the native shell to the hot backend over the development channel, so the hook works the same in both and re-binds to the current backend after hot reloads and shell relaunches.

### Fixed
- **Hydration failures show up in development** — a client bundle that throws while its modules evaluate (for example a bundler `SyntaxError`) stopped the hydrate entry before its error handler existed, so the page stayed static with nothing in the console or the dev overlay. The dev overlay now reports errors from the hydrate entry script until the root mounts, the dev entry prints hydration failures with `console.error`, and a URL with no matching client route is reported instead of silently skipping hydration. Production bundles are unchanged.
- **Shared Elysia schemas in the browser** — the client stub for `elysia` returned each `t.*` call's first argument, so a schema shared with the client (e.g. `t.Union([...]).anyOf`) was a different value in the browser than on the server. The stub now re-exports Elysia's browser-safe schema builder (`elysia/type`) and still keeps the Elysia server out of the client graph.
- **Server builds on Bun 1.4.6** — the server route registry loaded route modules a second time as raw source on Bun 1.4.6, skipping the server transforms, so a package build kept browser-only `clientModule()` code in its server artifact. Route files now resolve to their real path, with one transformed copy per module.
- **Open events in `furin dev`** — a desktop app whose open-url handler needed backend services had no supported way to receive events in development, because the backend runs in a separate process from the native shell. Handing a backend-created handler to the native entrypoint through `globalThis` worked in builds and crashed `furin dev` at launch (`The native link handler was not initialized`).
- **Backend edits no longer crash `furin dev` on workspace executables** — after a hot reload, dev SSR re-reads workspace package sources, and a source that starts with a shebang (such as `@teyik0/furin-electrobun`'s CLI entry) failed with `Unexpected #!/usr/bin/env bun` and stopped the dev server. This broke any backend edit in the monorepo's desktop example. The shebang is now preserved and skipped by the dev transform.

### Changed
- **Native `open-url` re-emission** — when `onOpen` is defined, Furin no longer re-emits launch and second-instance inputs to native `Electrobun.events.on("open-url")` listeners, so an event is not handled twice. Apps without `onOpen` behave as before. A second instance now also forwards SDK `open-url` events it receives to the primary instead of dropping them. **Migration:** move backend-created handlers into `onOpen`, and delete the `globalThis` handoff and the native entrypoint's `open-url` subscription.
- **Browser session in desktop `furin dev`** — without `--desktop`, `furin dev` no longer opens the system browser by itself. It prints a single-use `Open in browser:` link in the terminal; the link does not expire, and clicking it opens an authenticated tab on the same backend.

## [0.9.0-alpha.2] — 2026-11-12

### Breaking
- **Two file-routing styles: Next.js and TanStack Start** — `furin({ style })` is required and picks the convention of `pagesDir`: `"nextjs"` (App Router: top-level `layout.tsx`, `page.tsx`, nested `layout.tsx`, `[id]`, `[...slug]`/`[[...slug]]`, `(group)`, `_private/`, `error.tsx`, `not-found.tsx`; `route.ts` is rejected, declare API routes on Elysia) or `"tanstack"` (TanStack Start: `__root.tsx`, `index.tsx`, `route.tsx`, `$id`, `$`, `{-$lang}`, `(group)`, `-private`, flat `posts.$id.tsx`, pathless `_auth.tsx`, un-nested `posts_.$id.tsx`, and `.error()`/`.notFound()` on the route). The Furin convention (`root.tsx`, `_route.tsx`) is removed: rename `root.tsx` to `__root.tsx` and `_route.tsx` to `route.tsx` for the TanStack style. `pagesDir` defaults to `src/app` (`nextjs`) or `src/routes` (`tanstack`) instead of `src/pages`.
- **TanStack Start route ids in both styles** — `defineRoute(id)` takes the TanStack Start id: a layout is `"/board"` (was `"/board/_route"`), an index page ends with a slash (`"/board/$boardId/"`, was `"/board/[boardId]"`), dynamic segments are `$id` and catch-alls `$`. Moving between styles only renames files. The route config checks print the id to write for every file.
- **Catch-all params are `_splat`** — a catch-all segment is read as `params._splat` instead of `params["*"]`, in schemas, loaders, `staticParams()` results and `<Link params>`. `[...slug]` and `[[...slug]]` both map to the same `$` catch-all.
- **Builds need a routing style** — `furin.config.ts` `apps` entries require `style`, a top-level `pagesDir` requires the new top-level `style`, and `furin build`/`furin typegen` take `--style` with `--pagesDir`. A build with no app configured and no `furin()` mount fails instead of falling back to `src/pages`.
- **Drizzle ORM 1.x** — `@teyik0/furin/sync/drizzle` now requires `drizzle-orm ^1.0.0-rc.4`; 0.45 is no longer supported. Drizzle 1.0 renames the database types the adapter accepts (`BunSQLiteDatabase` is `SQLiteBunDatabase`, and `BunSQLDatabase` moves to `drizzle-orm/bun-sql/postgres`). Create the database with `drizzle({ client })`: in 1.0, `drizzle(sqlite)` reads the `Database` as a config object and silently opens a new in-memory database, so the adapter would journal into a database your queries never see. See the [Drizzle v1 upgrade guide](https://orm.drizzle.team/docs/upgrade-v1).

### Added
- **Optional path segments** — `{-$lang}/about.tsx` serves `/about` and `/fr/about` (pattern `/:lang?/about`); `<Link>` drops the segment when the param is omitted.
- **Route-defined boundaries** — in the TanStack style, `.error(Component)` and `.notFound(Component)` render in place of the route inside its parent layout, catching its own failures and those of the routes below it; on `__root.tsx` they are the app-wide boundaries.

### Changed
- **Electrobun is a peer range** — `@teyik0/furin-electrobun` declares `electrobun ~2.0.2` as a peer dependency instead of pinning `2.0.2` as an optional dependency, so projects choose their 2.0.x release. The installed launcher is the single source of the SDK version: `prepare`, `dev` and `build` write it to the generated Hutch config instead of `2.0.2`, so the launcher and the paired runtime always come from the same release. They also reject a release outside the range (`electrobun 2.1.0 is installed; Furin supports ~2.0.2`) and a devkit whose `electrobun/main` is no longer the module the generated bootstrap imports. CI packages a real macOS SDK archive and the example desktop app on the range's floor and on the locked release (2.0.6), and a weekly workflow repeats it on `electrobun@latest`.
- **`@types/bun` is a required peer** — `@teyik0/furin`'s published declarations use Bun types (`BunPlugin`, `Bun.SQL`, `bun:sqlite`…), so a project without them failed to type-check; the peer is no longer marked optional. Bun installs it automatically, and generated projects already list it.

## [0.9.0-alpha.1] — 2026-11-12

### Fixed
- **Elysia and TypeBox peers accept newer releases** — `@teyik0/furin@0.9.0-alpha.0` published exact versions (`elysia@2.0.0-rc.1`, `typebox@1.3.34`, `@elysia/eden@2.0.0-rc.1`, `@elysia/static@2.0.0-rc.0`), so no install could satisfy both Furin and `elysia@2.0.0-rc.3`, which requires `typebox >=1.3.35`. They are now ranges: `elysia ^2.0.0-rc.1`, `typebox ^1.3.34`, `@elysia/eden ^2.0.0-rc.1` and `@elysia/static ^2.0.0-rc.0`. `@teyik0/furin-electrobun` declares `elysia ^2.0.0-rc.1`.
- **React and TypeScript ranges** — `@teyik0/furin` declares `react` and `react-dom` `^19.3.1` (the floor `react-server-dom-webpack@19.3.1` requires) and `@teyik0/furin-electrobun` declares `react` `^19.3.1`, and the `typescript` dependency is `^7.0.2` instead of exactly `7.0.2`. TypeScript 8 stays excluded because request field inference uses `typescript/unstable/async`.

### Changed
- **`notFound()` takes optional options** — call `notFound()` without arguments; `notFound(undefined)` and `notFound({ message, data })` still work.
- **Desktop development runs in two processes** — in a desktop project, `furin dev` runs the backend in the hot worker and starts the native shell from `@teyik0/furin-electrobun/desktop-dev`; native edits relaunch the shell without restarting the backend. It requires `@teyik0/furin-electrobun` 0.2.0, which declares `@teyik0/furin` `>=0.9.0-alpha.1 <0.10.0`.
- **Desktop documentation** — ten task-oriented guides under Desktop (Start Here, Build Your App, Ship) replace the overview and client pages, with the architecture and migration guides in a Reference section. The docs use a workbench layout with a Web/Desktop platform switch and serve generated Markdown and LLM indexes for both platforms.
- **Faster CI** — core, electrobun and the apps run on separate Ubuntu and Windows runners, and the WebView conformance suite has its own job; they previously ran back to back. Tests drive startup and shutdown budgets with fake timers, stop production servers without the 5-second pre-stop delay, share builds that asserted the same output, and drop duplicated cases: core runs in about 90 s locally instead of 235 s, electrobun in about 27 s instead of 76 s.
- **Weekly Elysia check** — the scheduled workflow tests the latest `elysia@rc` instead of the stale `next` tag.

## [0.9.0-alpha.0] — 2026-11-11

### Breaking
- **Elysia 2 release candidate** — Furin now requires `elysia@2.0.0-rc.1`, `@elysia/eden@2.0.0-rc.1` and `@elysia/static@2.0.0-rc.0` instead of the `2.0.0-beta` line. Update these pins together; generated projects use them. Elysia `2.0.0-rc.1` removes the typed `Elysia#method(method, path, …)` overload: declare custom methods with `Elysia#route(method, path, …)`. See the [Elysia 2 RC release note](https://next.elysiajs.com/blog/elysia-20-rc/) for the remaining breaking changes.
- **The application owns evlog initialization** — Furin no longer calls `initLogger()` or accepts `logger.sampling`. Configure global service identity, sampling, redaction, and drains with evlog's `initLogger()` in the server entry. Request-level `logger` options remain per instance. Generated projects initialize evlog explicitly; Furin also works without initialization using evlog's defaults.

### Added
- **`@teyik0/furin-electrobun`** — a new package that ships a Furin application as an Electrobun desktop app. `desktopApp()` is an Elysia plugin configured with static options, a factory receiving the preceding plugins' services and state (`desktopApp(({ service, store }) => options)`), or an explicit app and factory (`desktopApp(app, configure)`); factories run once at plugin installation. The listener comes from the application's own `.listen(...)`, so web and desktop share hostname, port and TLS settings; entries that only export an app default to `127.0.0.1` and a free port. `useDesktop()` from `@teyik0/furin-electrobun/client` gives pages the desktop status and `browser.open`. The `furin-electrobun init | dev | build | prepare` commands set up and build a project.
- **`furin dev [--web | --desktop] [--port <number>]`** — runs the configured server entry with HMR. In desktop projects it selects the web or native mode.
- **`furin build --output app | server` and `--external <package>`** — Bun only. `--output app` (or `bun.output` in `furin.config.ts`) emits an inert `app.js` instead of the listening `server.js`; `--external` (repeatable) excludes a package from the server and RSC bundles.
- **Config extensions** — `furin.config.ts` accepts a `desktop` key, and integrations augment the `FurinConfigExtensions` interface to type their own settings.
- **Sync clients outside the browser** — `createSyncClient` from `@teyik0/furin/sync/client` (also exported from `@teyik0/furin/client`) subscribes to live queries from any JavaScript runtime with a WebSocket. `createLocalSyncClient({ app, sync })` from `@teyik0/furin/sync` returns the same `SyncClient` for a consumer in the application's Bun process.
- **Event connection validity** — `furinSync({ connection })` returns a `SyncConnectionLease` (`{ signal, release }`) that ends an authenticated event connection when the application revokes or expires it, even while the journal is silent.
- **Lazy sync adapters** — `furinSync({ adapter })` also accepts a factory `() => adapter`, called once at composition.
- **Principal provenance for `invalidateSync()`** — `invalidateSync(sync, target, params?, { principal })` records which verified principal the change belongs to, so clients keep targeted invalidations instead of a full reset. Custom adapters receive it as the optional second argument of `appendInvalidations(invalidations, principal?)`.

### Fixed
- **Server-only modules keep one instance in development** — local and aliased imports of a page are versioned so HMR re-renders them, which also evaluated a second copy of server modules the server entry had already loaded: a database handle, an instance lock or a worker opened twice. A module that imports `@teyik0/furin/server-only` now keeps its file identity, so pages share the server entry's instance. Such modules render no component; Bun's watcher still reloads them on edit.

## [0.8.0-alpha.0] — 2026-10-19

### Breaking
- **The sync client is an Eden plugin** — `createClient`, `withSync`, `SyncClientOptions` and the client `retry` option are removed. Build the client with Eden and add `furinSync` from `@teyik0/furin/client`: `treaty<Api>(origin, config).use(furinSync).api` (in memory: `treaty(app).use(furinSync)`). `await api.cards({ id }).get()` is plain Eden and tracks nothing; `api.cards({ id }).get.live(options)` is a live query: awaited like the GET (in a loader it registers the page's dependency), subscribed by `useQuery(live, { select })` and the target of `cache.update(live, transform)`. `useQuery(api.x.get, options)` and `cache.update(api.x.get, transform, options)` become `useQuery(api.x.get.live(options))` and `cache.update(api.x.get.live(options), transform)`. A mutation called with an options object gets an `Idempotency-Key` and its typed `optimistic` option; one called without options is a plain Eden call. Every mutation through the plugin applies its `x-furin-queries` invalidations to the query store. Retry moves to `useMutation(method, { retry, optimistic, onSuccess, onError })`: one key per `mutate()`, reused by every attempt, retried only on `409 FURIN_MUTATION_IN_PROGRESS` honoring `Retry-After`. A mutation lambda must call an Eden method synchronously with an options object for the key to attach; otherwise retry is disabled and development warns. Two calls sharing a caller-supplied key now each apply their optimistic update. Header forms are sent exactly as plain Eden sends them, including Eden's own handling of a `Content-Type` given as `Headers`, tuples or a capitalized key.
- **A live query's identity is its GET URL** — `SyncQueryMap`, `sync: { id, scope }` read declarations, `sync: { invalidate }` selectors and the object form `invalidate({ id, scope })` are removed. Every successful data GET of a `furinSync()` app is identified by its route pattern and params (`/cards/:id` + `{ id: "c1" }`; the query string is ignored), so `furinSync()` resolves the principal on those GETs. A successful mutation invalidates the GET at its own URL (`PATCH /cards/c1` → `GET /cards/c1`, `POST /boards` → `GET /boards`); `invalidate(pattern, params?)` from the handler context targets other GETs, an omitted param matching every value. Invalidations still apply only when the mutation succeeds or commits, refreshing `.live()` subscribers on every client, loaders that read the URL through `.live()` and the ISR and mixed page cache entries built from them.
- **One `invalidate()` for every target** — the `sync: { path, type }` and `sync: { tags }` route options (and their arrays), and the `invalidate` route option of `furinInvalidate()`, are removed. Call `invalidate({ tags })` or `invalidate({ path, type })` from the handler context, beside `invalidate(pattern, params?)`; in a `mutation()` route, inside the callback. A guard's static rules become `invalidate()` calls in its hooks, which add up with the handler's. `invalidate()` while handling a `GET` throws, and after `mutation()` resolved it throws in development and is ignored in production. Under `furinInvalidate()` the handler `invalidate()` takes the same targets and a successful mutation also invalidates the GET at its own URL: the server caches built from them are purged and only the initiating response reports them (`X-Furin-Revalidate`, `x-furin-queries`); nothing is journaled. `SyncRouteOption` and `SyncInput` are removed.
- **`idempotent: false` replaces `sync: false`** — a mutation route with `idempotent: false` still skips `Idempotency-Key` handling, response storage, replay and `mutation()`, but its invalidations now apply: caches are purged, the caller receives them, and they are journaled and broadcast. Such journal entries carry no principal, so other browsers refresh all their live reads. `sync: false` is removed, including on a GET, where it kept the read from being identified as a live query and from resolving the principal; declare such GETs on an Elysia instance without `furinSync()`.
- **`SyncAdapter.appendInvalidations()`** — custom sync adapters must implement `appendInvalidations(invalidations): Promise<string>`: journal the invalidations as one change without a mutation lease or principal and return its cursor (adapters that publish their own notifications publish it too). The SQLite, PostgreSQL, Redis, Drizzle and Prisma adapters implement it.
- **A mutation without `Idempotency-Key` runs** — `furinSync()` no longer answers `428`: the server generates a key, so the mutation runs in its transaction, invalidates and is broadcast, but is not deduplicated. A supplied key is still validated (`400`).
- **Navigation data comes from the page URL** — SPA navigation fetches `<page>?_furin=data` instead of `/_furin/data?path=<href>`, which is removed. The page's own Elysia route serves the payload, so parent guards, schemas and hooks run once, exactly as for the document, and the URL is matched only by Elysia. Furin removes the `_furin` marker before routing, so guards, loaders and render caches see the page URL. Being part of the URL, the marker gives documents and data separate CDN cache entries without `Vary`; keep the query string in the cache key. The Vercel adapter routes `?_furin=data` requests to the function. Proxy or firewall rules that allowed `/_furin/data` must allow page URLs with `_furin=data`, and guards that matched `/_furin/data` should use `isFurinPageRequest()`.
- **`route.elysia` requires `furin()`** — a route's Elysia handler no longer falls back to `Response.json(loader(...))` when it's mounted without the Furin plugin. It now throws, and layout loaders no longer run outside Furin, so loader data can't be exposed as public JSON by accident.
- **`defineRoute` requires its file key** — every page and `_route.tsx` layout calls `defineRoute(id)` with its file id, and `defineRoute()` without an id is removed. `config({ layout })` and the `FurinLayoutRoute` type are removed with it: the parent layout comes from the pages tree, typed through the generated `FileRoutes`, so a route no longer imports its layout. `root.tsx` keeps `defineRootRoute()`. The id is the app's prefix, then the file's path under `pagesDir` with brackets and route groups, without `/index`; layouts end in `/_route`. In `furin({ pagesDir: "./src/admin", prefix: "/admin" })`, `users.tsx` is `"/admin/users"` and `index.tsx` is `"/admin"`, so a pages directory serves one mount: mounting it under two prefixes of one application, or building it under two prefixes, throws with the directory and both prefixes instead of reporting stale ids for one of them. Give each mount its own pages directory. Furin doesn't rewrite existing files: the development server and `furin build` report a missing or stale id with the exact call to write, and an empty route file receives a starter route with its id. Migrate each route file:

  ```tsx
  // Before: src/pages/blog/[slug].tsx
  import { route as blogRoute } from "./_route";

  export const route = defineRoute()
    .config({ layout: blogRoute, mode: "ssg", params: t.Object({ slug: t.String() }) })
    .page(({ params }) => <h1>{params.slug}</h1>);

  // After
  export const route = defineRoute("/blog/[slug]")
    .config({ mode: "ssg", params: t.Object({ slug: t.String() }) })
    .page(({ params }) => <h1>{params.slug}</h1>);
  ```
- **Generated `RouteMap` uses exact route patterns** — `furin-env.d.ts` now declares one `RouteMap` entry per pattern (`"/weather/:city"`) instead of concrete-path index signatures, which failed with TS2411 under `skipLibCheck: false`. `RoutePatternMap` is removed. Concrete paths such as `/weather/paris` are resolved against the patterns by the client types, and static routes take precedence as they do at runtime. Regenerate `furin-env.d.ts` (`furin typegen` or the dev server) and replace `RouteManifest["/items/1"]`-style lookups with the pattern key. The output is sorted by pattern, so it's identical whatever the discovery order.
- **Strict internal destinations** — once `furin-env.d.ts` exists, `<Link to>`, `router.navigate(href)`, `router.prefetch(href)` and `useSearch(from)` reject unknown internal string literals, as structured `navigate({ to })` already did. The error names the route. Route patterns, paths matching a pattern and absolute URLs (`https:`, `mailto:`, `//host`) stay accepted, except that `useSearch()` doesn't accept absolute URLs. A value typed as plain `string` is accepted unchecked, as in TanStack Router. Cast intentional unknown paths with `as string`.
- **Route config checks replace the autofix** — the development server no longer rewrites route files. It used to insert a missing `config()`, `layout`, `mode` or `params`, repoint a wrong `layout`, delete a `revalidate` it judged unused, and replace an identity root layout with a document shell, even in files that were still being typed. It now reports these mistakes with the file, line and code to write, in the terminal and the error overlay. `furin build` and `furin typegen` fail on them before importing routes. A page's own `params` schema must declare every dynamic segment of its path, which the runtime already required once the route module loaded. Empty route files still receive a starter route. Run the dev server or `furin build` and apply the reported fixes.
- **`error.tsx` scope follows Next.js** — a directory's `error.tsx` and `not-found.tsx` no longer handle a failure of the layout beside them: a layout loader error now renders the parent directory's boundary. A failure that no deeper boundary declares renders the root boundary (else the built-in screen) inside the root layout. A shell render failure renders the root `error.tsx` instead of the page's nearest one, so the client hydrates the same document.
- **Layout props are scoped to their segment** — after a successful render a layout no longer receives its descendants' loader fields, and when a page returns a field with the same name the layout keeps its own value. This matches the typed props and the error and not-found renders. Read page data in the page and pass it down, or move it to the layout's loader.
- **One route-match payload** — `__FURIN_DATA__` and navigation data responses carry `__furinMatches`, one entry per route segment, instead of `__furinError`, `__furinNotFound`, `__furinStatus`, `__furinLayouts` and `__furinLayoutDeferred`. Anything that parsed those internal keys must read the failed match instead.
- **Removed tree builders** — `buildElement` is no longer exported from `@teyik0/furin`, and `buildPageElement`, `buildNotFoundPageElement` and `pickDeepestNotFound` are no longer exported from `@teyik0/furin/link`. The server and the client both render routes through one internal resolver.
- **Removed internal exports** — undocumented helpers that nothing outside Furin imported are no longer exported: `clientDirNameForPrefix` from `@teyik0/furin`; `CLIENT_FALLBACK_ROUTER`, `createSearchStore`, `decodeHashFragment`, `FALLBACK_SEARCH_STORE`, `generateHistoryKey`, `getHistoryKey`, `isSameOriginFetchResult`, `isStaleDeployResponse`, `navigationHrefPolicy`, `normalizePath`, `parsePageResponse`, `saveScrollPosition`, `SCROLL_STORAGE_KEY`, `searchSnapshotFromRouterContext`, `SearchStoreContext`, `stripHashFromHref` and `TRAILING_SLASHES_RE` from `@teyik0/furin/link`; `BUILD_OUTPUT_DIR` and `writeDevFiles` from `@teyik0/furin/build`; `getSyncPath`, `resolveSyncPath` and `runWithSyncPath` from `@teyik0/furin/sync`; and the `RedisPageCache` class from `@teyik0/furin/cache/redis`, whose `redisPageCache()` factory is unchanged. `CompileContext` (`@teyik0/furin/internal`) replaces `deploymentTarget` and `serveAssets` with `adapter` (the adapter's name and capabilities).
- **`furin({ prefix })` is the full physical prefix** — the client bundle is built for the declared prefix, like Next.js and TanStack Start `basePath`, so Furin no longer discovers a different prefix from the composed Elysia app and rewrites asset URLs at runtime. Mount Furin on an Elysia instance without a prefix: replace `new Elysia({ prefix: "/outer" }).use(await furin({ prefix: "/admin" }))` with `new Elysia().use(await furin({ prefix: "/outer/admin" }))`, and repeat the prefix in `furin.config.ts` `apps` or `furin build --prefix`. A mismatch fails at startup with the declared and the served prefix. Guards still apply from unprefixed parent instances. The `furin-base-path` meta tag is no longer emitted.
- **One application per `furin()` plugin** — a plugin owns one runtime (caches, build ID, watchers). Mounting it twice, or starting a container that holds it in a second application, throws. Call `furin()` once per application.
- **Runtime state needs a binding** — once a Furin runtime exists, Furin state read outside a request or `withInstance()` throws instead of falling back to the only runtime or a shared default. A compiled app is found by its declared prefix only; a build for another prefix no longer answers, and several builds for one prefix need the matching `pagesDir`.
- **`logger.sampling` conflicts throw** — evlog's sampling is process-wide. A second `furin()` with a different `logger.sampling` now throws instead of being ignored; omit it to inherit the active configuration.
- **Deployment adapters replace the `vercel` config key** — `furin.config.ts` no longer accepts `vercel: { regions }`. Configure the adapter in `targets` instead: `targets: ["bun", vercel({ regions: ["cdg1"] })]`, with `vercel` imported from `@teyik0/furin/adapters/vercel`. `targets` now lists what `furin build` builds without `--target` (default `["bun"]`), and `--target <name>` builds the configured entry of that name. The `vercelConfig` build option is removed and `buildApp({ target })` accepts adapter objects and lists.
- **Prerendering runs in the built bundle** — `buildSSGCacheSnapshot` is no longer exported from `@teyik0/furin/build`. Bun builds render the SSG snapshot with the production server bundle in a child process and write it to `furin-prerender.json`, which the bundle imports, so a Bun server bundle now consists of `server.js`, `_furin-app.js`, `chunk-*.js` and that file. Deploy the whole target directory. Compiled executables are built from that bundle and embed the snapshot. Build-target manifests no longer repeat `serverEntry`, which the build manifest already records.
- **Mounted apps come from evaluating the server entry** — without `apps` or `--pagesDir`, `furin build` and `furin typegen` evaluate the server entry in a child process, where `furin()` records its `{ pagesDir, prefix }` and mounts nothing, instead of statically scanning for literal `furin({ pagesDir: "..." })` calls. Aliased imports and computed options are now found. The server entry must evaluate at build time (the Elysia AOT step already required it); otherwise list the apps in `furin.config.ts` `apps`.
- **Search input vs output** — navigation `search` (`<Link>`, `navigate()`, `RouteSearch`) now uses the schema's input side, where defaulted and optional fields are optional, and becomes required when a field is required. `useSearch()` reads the validated output (`RouteSearchOutput`). A route with a required query field now needs `search`. TypeBox doesn't carry `default` in its types, so use `t.Optional(t.Number({ default: 1 }))` for fields that links may omit.
- **Cache keys are the decoded declared query** — ISR documents, navigation data, PPR public shells, the cached public segments of mixed routes (such as an ISR layout around an SSR page) and the development ISR loader cache are keyed on the route's declared query params as the schema decoded them, serialized like `<Link>` builds URLs: sorted, with schema defaults left out. Undeclared params such as `?x=1` or `utm_*` no longer create entries, reordered params share one, `?page=01` and `?page=1` share one, and `/search` shares the entry of `/search?page=1` when `1` is the default. Public loaders and the shell see exactly that canonical query, so a route without a query schema gets an empty query there; `requestLoader` holes and SSR segments still receive the full request query. On Vercel, PPR prerenders now declare `allowQuery` (the declared keys plus `__furin_path`), so a PPR route's `requestLoader` sees only the declared query, in `query` and in `request.url`.
- **`RouterProvider` failure props removed** — `initialError` and `initialNotFound` are removed from `RouterProviderProps` (`@teyik0/furin/link`). The provider reads the hydrated failure from the route matches in `initialData`, so a page hydrated with an error is never treated as loaded for optimistic refreshes. Drop both props when mounting `RouterProvider` directly.
- **Static exports render from a production bundle** — `furin build --target static` builds a temporary server bundle and renders the pages in a child process, like the other targets, instead of rendering sources in the build process. Pages render with `NODE_ENV=production` and React's production renderer. `import.meta.dir` and `import.meta.url` in loaders and `staticParams()` resolve inside the temporary bundle, which is deleted after the export: read content files relative to `process.cwd()`, the project root. Plugins marked `buildOnly` now also apply to rendering. A failed export keeps the previous `dist/` instead of deleting it first.

### Added
- **`invalidateSync(sync, target)`** — invalidates outside a request (cron jobs, webhook consumers) any target the handler's `invalidate()` takes: a GET pattern and its params, `{ tags }` or `{ path, type }`. Pass the same `sync` options as `furinSync()` and `furin({ sync })`: they select the adapter that journals the change and the notifier that wakes browsers. Pages and ISR entries built from the URL are purged first, as for an in-request `invalidate()`. Patterns and params are typed from the registered app.
- **Typed `invalidate()` patterns** — register the application once, `declare module "@teyik0/furin" { interface Register { app: typeof app } }`, and `invalidate()` accepts only its GET patterns (prefix included, e.g. `/api/boards/:boardId`) with params typed from the pattern.
- **Adapter contract** — a deployment target is a `FurinAdapter` (`name`, `capabilities`, `runtimeModule`, `onBuildComplete`), exported as a type from `@teyik0/furin/config`. The framework builds client assets, one server bundle from the adapter's typed runtime module and the prerender output, then hands `onBuildComplete()` data only. The runtime reads the capabilities (`assets`, `publicCache`, `websocket`) instead of checking for Vercel, and an external runtime cache provider can declare a `scope`, which Vercel sets to its deployment ID, to keep PPR artifacts of deployments apart.
- **Mount check** — server builds compare the `furin({ pagesDir, prefix })` calls made while Elysia AOT evaluates the server entry with the apps they built, and fail with both lists on a mismatch instead of starting with "No pre-built assets found" or serving another pages directory.
- **`furin({ cachePurger })`** — scopes the CDN purge hook to one application, which receives only its own physical paths. `setCachePurger()` remains the fallback for applications without one.
- **`furin typegen`** — writes `furin-env.d.ts` for the mounted apps without starting or building them, so CI can run it before `tsc`. `furin build` now writes the file too. Before, only the development server did, although the documentation said builds generated it.
- **Composite client references** — support function components declared with `"use client"` inside server composites on Bun 1.4.2, including loader-only browser imports, React DOM hydration and `Link` navigation with router context.
- **Route ids** — `defineRoute("/board/[boardId]")` is keyed by the file's route id (the app's prefix, then its path under `pagesDir`, with brackets and groups, without `/index`; layouts end in `/_route`). `furin-env.d.ts` declares a `FileRoutes` interface from the pages tree of every mounted app, in development as well as on `furin build` and `furin typegen`, so a route inherits its parent layout's data, params and query without importing it. Calling `.page()` on a layout id, or `.layout()` on a page id, is a type error, and the route config checks report a stale id with the id to write. `writeRouteTypes()` takes the mounted apps (`{ pagesDir, prefix }[]`) to emit `FileRoutes`.
- **`sync({ secret })`** — principal hashes sent in `x-furin-query` and stored as `principal_hash` become HMAC-SHA256 keyed by the secret (at least 32 characters, the same on every node) instead of a plain SHA-256 that could be reversed for emails or sequential IDs. Without a secret, production logs a warning. Journal rows written before the secret was set fall back to a full refresh.
- **`furin({ cacheTagPurger })`** — scopes the CDN tag purge hook to one application, like `cachePurger` for paths. The adapter's tag purger remains the fallback, and a purger shared by several applications is called once per `revalidateTag()`.

### Changed
- **Elysia beta update** — pin `2.0.0-beta.32` across the workspace, generated projects, documentation and benchmark workflows, upgrade `@elysia/static` to `2.0.0-beta.3`, and migrate lifecycle hooks to the `on…` APIs while preserving Furin's public API and TypeScript inference.
- **Dependency security** — update compatible transitive dependencies and use the official selector-parser `7.1.6` fix. Local dependency patches are removed.
- **PPR in development** — development prerenders and resumes PPR documents like production, so a page that breaks a PPR rule fails in development with the error overlay instead of only in production. Development navigation data (`?_furin=data`) shares the development loader cache with documents, so an SSG loader runs once across a document load and navigations, and PPR navigation no longer reads the production shell cache.
- **Vercel waits for async plugins** — the Vercel handler awaits `app.modules` at cold start: requests wait until async Elysia plugins are applied, and a rejected plugin fails the function's initialization instead of serving the app without it. Custom `fetch` hosts should do the same.
- **Sync notification pacing** — cursor broadcasts to browsers are coalesced to at most one per 100 ms, always carrying the latest cursor, and a browser runs at most one full refresh per second after `reset` catch-ups, so one writer looping mutations no longer makes every client re-run all its loaders. Other browsers see changes up to 100 ms later.
- **One client strip plugin** — development and production client builds share one strip plugin. Production client bundles now stub `elysia` and `bun:*` imports in client-kept modules, as development already did; a client component rendering an Elysia schema gets the stub in the browser.
- **Router context subscriptions** — `Link` and `useNavigate()` read a stable router handle and subscribe to navigation state, so a `Link` re-renders only when its own active state changes instead of three times per navigation.
- **Root module in development** — `root.tsx` loads through its versioned module identity, so its top level runs once per edit instead of twice and root edits refresh 404 pages. Like page modules, edits to the root's Elysia hooks need a restart. A page added while the development server runs under a parent application with hooks prints a warning, because those hooks only apply to it after a restart.
- **Production client from the package build** — the production browser bundle now loads Furin's compiled client (`dist/`) like development, as Next.js and TanStack Start do, so development and production run the same client code. The browser entries (`@teyik0/furin/client`, `/link`, `/search` and the browser `/rsc`) are built together, so their shared modules, such as the document and query contexts, are emitted once instead of once per entry. `@teyik0/furin/search` now resolves in development, and client render errors open the development overlay in applications. Not breaking for applications.

### Fixed
- **In-memory Eden clients under Elysia AOT** — an Elysia instance called in memory through `treaty(app)` compiles its own router, so AOT builds now export it from the application entry and Elysia compiles its manifest too: the AOT build records every instance `treaty()` from `@elysia/eden` receives while the application evaluates. Such an instance must be named (`new Elysia({ name: "api" })`); the build fails otherwise.
- **Windows development route refresh** — on Windows the development server reported edited route sources with backslashes, so their dev ISR/SSG loader output was not cleared: after a params or query schema edit, a navigation could keep loader data parsed with the previous schema. Edited sources are now reported with forward slashes, the form route snapshots and caches use. The loader cache also accepts native paths, so edits to shared workspace sources clear their entries too.
- **Packaged apps in production** — `--target package` compiled `register.js` with the development JSX runtime, whose `jsxDEV` is undefined in production hosts. It is now built for production. Its SSG snapshot is rendered by mounting the built package, like the other targets.
- **Build-time state** — builds no longer install production templates or clear SSG caches in the build process, so apps build in parallel and a static export leaves no runtime state behind.
- **One not-found path** — development and production answer a URL without a page the same way: a page Elysia has no route for (the root catch-all page, or a page added while the development server runs) is rendered as a document or navigation data; otherwise a document gets the root not-found page and a navigation data request an empty `404`, after which the router loads the URL as a document. Development no longer renders a page for a non-GET request.
- **Route edits during a refresh** — a save that lands while the development server refreshes routes, such as format-on-save, now triggers another refresh instead of being ignored.
- **Dev server crash on invalid pages** — Bun 1.4.3 can crash its dev server when a bundler plugin throws from `onLoad` ([oven-sh/bun#46076](https://github.com/oven-sh/bun/issues/46076)). In development, the client strip plugin no longer throws: a syntax error is left to Bun, which keeps the last valid module, and any other transform failure becomes a module that rethrows it while the server reports it to the overlay. Production builds still fail.
- **Error hydration** — a shell render failure and a `head()` failure no longer hydrate a different tree than the server sent: the client rendered the full layout tree around the error while the server sent the bare error document or the root layout alone.
- **Inherited params and query types** — a route's loader, head, page, `RouteParams`, `<Link>` and `navigate()` types now include the params and query schemas declared by its layouts. A child schema overrides a parent field with the same name, which matches how the runtime merges schemas.
- **Composite Link navigation in development** — load Flight Link references through the public browser export so they share the application's router context, preserving SPA navigation and mount prefixes after hydration and HMR in published-package consumers. Production resolves both hydration and reference imports to the same source modules.
- **Loader fallback layouts** — preserve successful ancestor data with each layout's scope during 404 and error rendering, including client navigation and hydration. Skip layouts whose loaders failed instead of invoking them with missing required props.
- **Development HMR aliases** — refresh server-rendered components imported through TypeScript path aliases after edits, including ISR layouts, re-exports and dynamic imports, while preserving React and framework singleton modules.
- **Application isolation and composition** — isolate page caches, queries, sync principals, logging, development graphs and watchers across independent applications. Furin no longer patches `Elysia.prototype` or reads Elysia internals: each application binds its requests with a public `.wrap()`, and the most specific prefix owns a request whatever the mount order.
- **Development source edits** — an edit to a shared source file now clears the dev loader cache of every application that depends on it, not only a default bucket.
- **Invalidation headers** — `revalidatePath()` called outside a request no longer leaks into the next response's `x-furin-revalidate`, and standalone `furinSync()` or `furinInvalidate()` applications keep each request's invalidations separate.
- **Server/client compilation** — resolve builder bindings and static aliases, reject ambiguous server-only chains and process every supported script extension.
- **Client boundary interop** — preserve canonical Flight identities through shared barrels and CommonJS exports, and reject unresolved Furin namespace escapes before browser compilation.
- **Rendering and navigation** — preserve rich loader values through SSR/RSC hydration, stream deferred data progressively, release cancelled transports, retain error/404 markers and normalize links, route specificity, params and search selectors consistently.
- **Sync and cache integrity** — share HTTP response finalization and replay semantics, restrict journal recovery to the current principal, encode invalidation paths safely and bound the memory cache. Existing PostgreSQL journals require the bundled idempotent migration to add `principal_hash`.
- **Build and lifecycle safety** — copy symlinked assets into isolated outputs, fingerprint transitive server dependencies, avoid Vercel function-name collisions and run Elysia cleanup after graceful connection and background-work draining.
- **Development ISR loader cache keys** — the development server caches ISR loader output under the route's declared query params in sorted order, like production ISR documents. `?utm_source=…` or reordered params no longer re-run the loaders, and the loaders see only the keyed query.
- **Client components in Flight renders** — RSC renders no longer rewrite `lazy._init`, `forwardRef.render`, memo `type` or add `$$typeof`/`$$id` to the user's `"use client"` exports that SSR and the browser also use. Client references are looked up in a registry instead.
- **PPR request fields through `<Await>`** — a production PPR page reading a `requestLoader` field through `<Await>` inside `<Suspense>` no longer hangs. A field read outside a Suspense boundary now reports that rule instead of "PPR requires a complete root HTML document".
- **Source lines in stack traces** — transforms keep the line breaks of the code they remove, and the development loader lets Bun transpile route sources itself, so client and server stack traces in development point at the source line.
- **Invalid `_route.tsx` in development** — a `_route.tsx` whose `route` export is not a layout chain now shows in the error overlay instead of rendering the page without its layout.
- **One route scanner** — page discovery and the native route tree share one file manifest: a symlinked page file is served instead of returning 404, and an invalid dynamic segment above a convention file fails the build too. Route config checks now also validate routes that import `defineRoute` from `@teyik0/furin/client`.
- **Per-runtime state** — a runtime's development or production mode is fixed when `furin()` creates it, so a production runtime never exposes raw error messages, and the sync safety poll interval follows each runtime instead of the first import. Shutting down one production server no longer waits for request-log drains of another server in the same process.
- **Development route modules** — each application's development route module is a Bun virtual module, so a runtime plugin registered earlier in the process with a broad filter no longer answers for it.
- **RSC development codec** — the on-demand Flight codec is built in a private temporary directory that is removed after import, instead of a predictable directory left in the shared temp dir.
- **Server bundle size with client references** — servers register only the client exports their RSC graph references, so a `"use client"` module such as `furin/link` no longer pulls the browser router and Flight client into server bundles.

## [0.7.0-alpha.3] — 2026-10-04

### Added
- **Route groups** — directories such as `(admin)` organize pages without adding a URL segment, while preserving nested layouts, loaders, and error boundaries. Groups can be nested; conflicting public route patterns are rejected.

### Fixed
- **Sync with Elysia mounts** — preserve native `.mount()` compilation and request forwarding for root and prefixed handlers, including Better Auth GET and POST endpoints. Ordinary `.all()` mutations retain authorization before reservation/replay, idempotency, and atomic transactions.
- **Vercel production prerenders** — generate SSG/ISR fallbacks through the compiled production handler, preserving mounted browser event scripts, custom sync paths, and production-compatible React Server Component payloads.

## [0.7.0-alpha.2] — 2026-10-04

### Fixed
- **Isolated Elysia AOT evaluation** — Vercel and Bun builds evaluate the server entry in a disposable Bun worker, preventing in-memory API requests during ISR/SSG prerendering from sealing the instance later extended with `.use()` or `.setup()`. The existing `api.use(await furin(...))` API and AOT compilation remain supported.

## [0.7.0-alpha.1] — 2026-09-27

### Breaking
- **Eden-native sync client** — `useSync()` and its mutation callback types are replaced by `createClient()` / `withSync()` from `@teyik0/furin/client`. Call typed Eden mutations directly and use per-call `optimistic(cache)` with `cache.update()` instead of copied component state and manual rollback callbacks.
- **Request-loader context collisions** — `requestLoader()` fields may no longer use Elysia context names or `log`; rename conflicting fields so inherited private data cannot shadow request context.
- **Page-owned metadata** — `.head()` terminates with `.page()`; headed layouts are rejected by the route builder. Move route metadata to the page.
- **Route loader access** — the type-only `route.useLoaderData()` methods are removed. Use `getRouteApi("/board/:boardId").useLoaderData()` from `@teyik0/furin/client` to read the active page's loader data at runtime.

### Added
- **Typed imperative navigation** — `useNavigate()`, `useRouter().navigate()`, and `useRouter().prefetch()` accept generated route patterns with typed `params`, `search`, and `hash`, using the same URL resolution as links. Router navigation and prefetch retain their raw-URL overloads.
- **Active route readers** — `getRouteApi(pattern)` exposes typed `useParams()` and `useLoaderData()` for the active page without importing its route module or rerunning loaders. Readers follow rendered snapshots through SSR, hydration, refreshes, and navigation, with request-scoped data and HMR-stable context identity.
- **Shared Eden queries** — `useQuery()` shares typed GET results across consumers, supports query arguments and `select`, and hydrates completed loader reads without an initial browser refetch. GET identities and resource scopes drive targeted invalidation, with an augmentable `SyncQueryMap` contract.
- **Optimistic query and loader updates** — Eden mutations can project shared GET results or typed route snapshots through `cache.update()`. Tracked object and array references connect query updates to public, deferred, and request-private loader props, while concurrent mutations retain independent contributions and reconcile with fresh server data.
- **Atomic ORM mutations** — `drizzleSyncAdapter()` supports Bun SQLite and PostgreSQL, and `prismaSyncAdapter()` supports Prisma 7 with PostgreSQL. The typed `mutation(tx => ...)` callback commits business writes, response replay, and the change journal together, rolling back on failed results or validation; invalidations and notifications follow commit.
- **Inherited request data in SSR loaders** — descendant SSR loaders can await ancestor `requestLoader()` fields individually without waiting for unrelated fields. SSG/ISR public loaders remain isolated from private ancestor data.
- **Metadata without a public loader** — `.head()` can follow `.config()` or `.requestLoader()` directly when metadata only needs validated route values and synchronous public ancestor fields.

### Changed
- **Elysia beta update** — upgrade from `2.0.0-beta.20` to the pinned `2.0.0-beta.21`, aligning the workspace catalog and lockfile, generated-project dependencies, deployment documentation, and CI benchmark workflows.
- **Task-manager sync example** — board and card mutations now use the enriched Eden client, scoped query invalidation, shared optimistic projections, and atomic Drizzle transactions, with reusable card mutations and fewer duplicated UI snapshots.
- **Route-pattern DX** — `Link` destinations autocomplete generated patterns and require their path params. `useSearch("/board/:boardId")` infers search fields from the route pattern without interpolating the current URL; `RouteMap` and `RoutePatternMap` remain available.
- **Isomorphic task-manager client** — the server branch passes the Elysia API instance directly to `createClient()`, removing the custom fetcher and HTTP roundtrip; the browser branch uses the current origin.
- **Native React mutation state** — task-manager board creation, card creation, and board deletion use `useActionState()` for result and pending state, with `startTransition()` for button-triggered deletion. Optimistic card updates and direct drag-and-drop handlers remain unchanged, without a Furin form wrapper.
- **Lazy documentation features** — documentation search loads on demand, and sync documentation is imported only for its route, reducing client code loaded by other pages.

### Fixed
- **Task-manager board creation** — clear the board name after a successful creation through the mutation's `onSuccess` callback, while preserving the draft after a rejected creation.
- **Development HMR** — component-only route edits retain loader data when imported server dependencies are unchanged; server edits still refresh data.
- **Eden loader errors** — thrown Problem Details retain their HTTP status and public message, including error boundaries and uncached ISR failures.
- **Navigation parameter inference** — dynamic navigation requires only URL segment keys; inherited non-URL schema fields retain their optionality, and union destinations preserve the matching params contract.
- **Root not-found hydration** — root 404 responses serialize the same validated route context rendered by the root layout, keeping initial HTML and client hydration consistent.
- **Sync reconciliation and isolation** — pending optimistic writes survive refreshes without duplicate inserts or increments; query caches reject late responses from a previous principal, and private query seeds stay request scoped.
- **Public query cache dependencies** — SSG, ISR, and PPR track discovered Eden query dependencies for invalidation, avoid publishing shared entries outside their cache lease, and remove obsolete ISR dependency registrations.
- **Development route recovery** — deleted route files render the root not-found page while topology catches up, failed route imports retain prior cache tags, and server transforms preserve static import attributes such as text imports.
- **Search route contracts** — `useSearch()` checks its route target before reading or updating search state, and selector reads stay current when the route or selector changes.
- **Task-manager draft recovery** — untouched card drafts follow refreshed server values while pending local edits are preserved.
- **Task-manager form feedback** — submission controls are disabled while pending, rejected creations retain the entered text, and retries clear stale error feedback. Closing the card creation form resets its draft and error before reopening.

## [0.6.0-alpha.1] — 2026-09-27

### Breaking
- **Request-private loader fields** — SSG/ISR `requestLoader()` fields are inferred from its return object and exposed as individual promises beside public loader props, without a `requestData` wrapper. SSR pages use `loader()` and `defer()` instead of declaring their own `requestLoader()`.
- **Loader context by segment mode** — SSR loaders retain the Elysia request context; SSG/ISR loaders receive only public route data and cannot read request-bound fields or private ancestor results.

### Added
- **Mixed rendering modes** — each layout and page keeps its own mode. Public SSG/ISR loader results remain cacheable under an SSR layout, while the combined HTML stays private. Public shells with request-private Suspense sections continue to use PPR.
- **Vercel sync notifications** — the Vercel adapter streams sync cursor events over Server-Sent Events; Bun servers continue to use the shared WebSocket channel.
- **Scoped Elysia guards for page requests** — page rendering and SPA navigation carry the request context needed by route guards.
- **Application CSP policy** — `furinCsp()` attaches an application-defined Content Security Policy to HTML responses and supplies a per-request nonce to SSR scripts.

### Fixed
- **SPA navigation** — prefetched redirects are checked again during active navigation, and superseded responses cannot override newer navigation.
- **Error recovery** — changing route data clears an error boundary without triggering another automatic refresh; manual retry still refreshes the route.
- **PostgreSQL sync recovery** — a durable cursor check recovers notifications missed by a transaction pooler, while failed reads keep their retry backoff.
- **Development and build reliability** — private request fields stream independently, source changes refresh pages, and Windows path handling remains stable.

## [0.5.0-alpha.2] — 2026-09-26

### Breaking
- **Elysia 2 Kiana contracts** — Furin now targets Elysia 2 and TypeBox 1 with the hook-first route signature. Run the official Elysia codemod before applying the Furin-specific migration steps.
- **Supported build targets** — `node` and `cloudflare` have been removed from `BUILD_TARGETS`; existing configurations using them now fail validation. Use the Bun or Vercel adapters described in the deployment guide.
- **Ordered `staticParams()` builder stage** — dynamic SSG/ISR params move from `config({ staticParams })` to `.config(...).staticParams(...).loader(...)`. Nested stages compose ancestor params top-down and expose typed parent loader fields as lazy promises; ancestor loaders execute only when a field is read and are single-flight within each branch.

### Added
- **Elysia AOT production builds** — Bun and Vercel builds compile listener-free Elysia application entries at build time, including handlers and schema validators.
- **Kiana-native schema and error paths** — document routes compose inherited query and params contracts with Elysia's native `schema: "merge"`, while framework JSON validation failures and generated examples use RFC 9457 Problem Details.
- **Shared page-cache adapters** — `furin({ pageCache })` can coordinate SSG, ISR, and PPR artifacts across Bun replicas. `@teyik0/furin/cache` exports the in-memory contract and adapter, while `@teyik0/furin/cache/redis` adds distributed regeneration leases, fenced commits, path/tag invalidation, rolling-build isolation, and safe `no-store` fallback during cache outages.

### Fixed
- **In-process Eden under AOT** — the task-manager example keeps its Eden Treaty loader DX while extending the same root Elysia instance with Furin, avoiding Kiana's one-AOT-application-per-process guard.
- **Single Vercel page-cache owner** — Vercel deployments now reject `furin({ pageCache })` during application initialization instead of mixing a custom Redis cache with native Prerender and Runtime Cache state. Bun deployments remain free to use shared page-cache adapters.
- **Distributed page-cache correctness** — shared SSG warm-up now publishes to the configured adapter, slow ISR followers wait for the active lease instead of duplicating work, stale PPR shells revalidate in the background, trailing-slash invalidation is normalized, and failed post-mutation invalidation no longer breaks idempotent replay.
- **Bounded shared-cache metadata** — the memory adapter reclaims expired leases and selector metadata, while Redis entries and reverse indexes use configurable retention with automatic pruning. Stale lease releases remain fenced from newer owners.
- **Embedded asset startup on Bun 1.4.0** — self-contained executables serve BunFS client and public files by direct path lookup instead of scanning embedded directories with `Bun.Glob`, avoiding the startup `ENOENT` while retaining traversal protection and cache headers.
- **Vercel public asset prefixes** — the Vercel target now mirrors the development and compiled-server behavior by copying `public/` under each application's prefix (`/public`, `/admin/public`, ...) instead of only the output root, so runtime asset URLs resolve without a post-build copy step.
- **Prefixed Vercel favicons** — each prefixed application now receives its conventional `/favicon.ico` asset alongside its prefixed public directory.
- **Windows compiled builds** — Bun executables use `server.exe` in build manifests and local tooling, virtual Bun build entries use normalized paths, `PATH` lookup respects the host separator, and CI exercises the Windows build, types, and tests.
- **Static output root protection** — static builds reject a Windows drive root as `outDir` before deleting output files.
- **Cross-drive build fingerprints** — framework source files keep their stable `furin/` fingerprint paths when Windows builds use a temporary directory on another drive.

## [0.4.0-alpha.2] — 2026-09-20

### Breaking
- **Flat loader props** — public loader fields from the complete layout chain are passed directly to `page()`, `layout()`, and `head()` instead of being nested under `data`. Migrate `page(({ data }) => data.posts)` to `page(({ posts }) => posts)`. `params`, `path`, `query`, and `requestData` remain explicit framework props; loaders may no longer return those names, React's `children`/`key`/`ref`, or keys beginning with `__furin`.
- **Synchronous `head()` data boundary** — metadata callbacks receive validated route context and synchronous public loader fields only. Deferred fields and request-private `requestData` are no longer exposed to `head()`; move metadata inputs into the synchronous loader result.
- **Sync path terminology** — `FurinSyncOptions.streamPath` is now `path`; `createSyncStreamPlugin()`, `getSyncStreamPath()`, `resolveSyncStreamPath()`, and `runWithSyncStreamPath()` are renamed to their `SyncChanges` / `SyncPath` equivalents. The generated browser config exposes `{ path }`, and the former sync, diagnostics, and DevTools SSE endpoints are removed.
- **Explicit distributed sync notifier** — production runtimes using a distributed `SyncAdapter` must now provide a `SyncNotifier`; use the native PostgreSQL or Redis notifier, or opt into `PollingSyncNotifier` as a compatibility fallback.
- **Application-owned theme bootstrap** — Furin no longer injects a theme initialization script in development. Applications that persist light/dark mode must initialize their theme themselves.

### Added
- **Native Vercel deployment target** — `furin build --target vercel` emits Build Output API v3 artifacts with Bun 1.4 Web Handlers, CDN-hosted client/public assets, native SSG fallbacks, ISR Prerender Functions, dynamic and prefixed routes, API routes, streaming, configurable regions, and build manifests.
- **Vercel cache and PPR integration** — `Vercel-Cache-Tag`, `invalidateByTag()`, and `waitUntil()` are connected to Furin invalidation; cached public PPR shells resume request-private content inside a Function, and Vercel owns deployed SSG/ISR freshness instead of Furin's process-local cache.
- **Platform runtime cache** — `@teyik0/furin/cache` provides TTL and tag-aware application caching with a memory fallback and an automatically installed Vercel Runtime Cache provider.
- **Bun 1.4 build primitives** — production clients use Bun's native Rust React Compiler and code splitting by default, compiled servers use split ESM bytecode, generated build entries are provided in memory through `Bun.build({ files })`, `optimizeImports` delegates explicit barrel optimization to Bun, and `--analyze` emits complete client metafiles for entrypoint, lazy-chunk, and source-contribution analysis.
- **Static preview and redirects** — `furin preview` serves static exports with Bun's native directory routes, including base paths, ETags, conditional requests, byte ranges, nested pages, custom 404s, and trailing-slash normalization; static loader redirects now emit portable HTML redirect pages.
- **Centralized development diagnostics** — a process-stable `DevGraph` owns route snapshots, module revisions, dependency chains, loader/import caches, HMR events, and metrics. A source-mapped browser overlay reports transform, import, loader, render, and hydration failures with route context, causes, import chains, retry, and automatic recovery.
- **Browser HMR conformance coverage** — real-browser tests verify state-preserving compatible edits, remounts after hook-signature changes (including `memo`/`forwardRef`), server reconnect recovery, atomic component/data updates, and an opt-in 2,000-edit soak run.
- **Live route-contract refresh coverage** — persistent TypeScript and browser tests verify that params, query, loader, cache-tag, rendering-mode, and schema edits propagate during development without restarting the server.
- **Native PostgreSQL sync notifications** — `postgresSyncNotifier()` uses Bun `SQL.listen()` / `SQL.notify()` with namespace-isolated channels, transactional post-commit delivery, listener teardown, and durable cursor recovery after reconnects.
- **Automated performance reporting** — deterministic client-bundle and compiled-binary budgets block regressions, while a credential-gated Vercel workflow publishes live Furin, Next.js, and TanStack Start latency comparisons on pull requests and weekly runs.
- **Dynamic weather example** — the weather application now demonstrates typed `/weather/:city` routes, ISR `staticParams()`, typed links, an SSR search redirect, mounted `basePath` support, deterministic UTC weekday formatting, and shared page-loading logic with route-level integration coverage.

### Changed
- **Filesystem-driven development graph** — route topology polling is replaced by filesystem watchers, content signatures, debounced reconciliation, monotonic revisions, and retry after failed rebuilds; route-module and dependency invalidation now flows through one graph.
- **Unified browser event transport** — sync, diagnostics, DevTools, and HMR lifecycle events share one versioned `/_furin/events` WebSocket with bounded buffering, heartbeats, replay cursors, and jittered reconnects.
- **Self-contained Bun binaries use native asset directories** — `--compile embed` now embeds client and public directories through Bun 1.4's `compile.assets` support and serves them through the same production static path as disk builds, removing Furin's generated per-file asset map and handlers.
- **Compact navigation responses and earlier streaming** — plain SSG/ISR route data uses a compact JSON envelope when lossless CrossJSON/route-frame features are unnecessary, while deferred SSR flushes the public shell earlier.
- **Zero-copy synchronous render context** — the loader result is now the canonical render context passed through server and browser adapters to pages and layouts. Furin only allocates a merged object when deferred data is present and an isolated shallow copy when `head()` executes, removing the unconditional render-context mapping without exposing hydration state to metadata mutations.
- **Bun server entry convention** — generated applications export their numeric `port`, guard `.listen()` with `import.meta.main`, and default-export the Elysia application so the same entry works for local Bun execution, compiled output, and Vercel Functions.
- **Route and deployment documentation** — guides, examples, generated declarations, and scaffolder templates now use flat loader props and the shared Bun/Vercel server-entry convention throughout.

### Fixed
- **Development recovery and routing** — compatible Fast Refresh edits preserve component state, hook-signature changes remount safely, a restored native HMR connection reloads the page to rebuild the module graph, initial loader errors reach the client boundary, route-data requests observe current topology, and CSS module imports survive client transforms.
- **Development assets and route metadata** — public files and development 404s are served before route loaders, configured ISR `revalidate` values survive dev/production/build manifests, failed rebuilds retry, and watcher replacement no longer drops file events.
- **Multi-tab sync no longer stalls mutations** — sync notifications, diagnostics, and DevTools events share one versioned WebSocket per page instead of consuming three long-lived HTTP connections per tab. Durable change replay remains on `/_furin/sync/changes`, while lifecycle cleanup, bounded buffering, heartbeats, and jittered reconnects keep concurrent tabs reliable.
- **Single sync startup catch-up** — browser sync seeds its cursor from the WebSocket's initial frame before issuing one `/changes` read, avoiding both a redundant pre-connection request and replay of retained history.
- **Atomic component/data HMR** — component-only edits preserve the current loader snapshot without a refetch, while edits to route data stage fresh data before React publishes the updated component, preventing transient new-code/old-data renders.
- **Vercel cache and stream correctness** — successful cacheable navigation payloads share the document's invalidation tags, query-dependent routes remain on demand, external prerendering bypasses process-local ISR state, and request-private PPR continuation state is authenticated and kept out of browser HTML.
- **Render context on failures** — SPA loader errors retain validated `params`, `path`, and `query`; SSR fallbacks receive the same route context; and root 404 rendering parses the root query schema with coercion, defaults, and repeated search parameters before rendering the layout.
- **Isolated metadata execution** — mutations performed inside `head()` can no longer alter page props or serialized hydration data, while routes without `head()` keep the zero-copy path.
- **Compiled application ports** — the generated Bun boot entry honors an exported numeric `port` whenever `PORT` is unset, while an explicit runtime `PORT` still takes precedence. Compiled workspace applications therefore retain their distinct local production defaults.
- **Stable HMR topology tests** — route-removal coverage waits for the dev route graph to converge to a 404 before the next schema test starts, eliminating the full-suite race without weakening the assertion.

## [0.4.0-alpha.1] — 2026-09-08

### Breaking
- **Strict route builder contract** — `defineRoute()` now exposes only `.config()` before `loader`/`page`/`layout` become reachable, and `.config()` requires `layout: <route>` and `mode` at minimum. The types-only parent reference is renamed from `parent` to `layout` and the overload matrix collapses from 8 signatures to 4 (one per schema shape); omitting `layout` keeps the route parentless. A new `defineRootRoute()` (the `createRootRoute` analogue) covers `pages/root.tsx` with `.config({ mode })` and no layout.

### Added
- **Elysia route builder** — legacy route definitions are replaced by a typed `defineRoute()` builder with schema-shaped overloads, `defineRootRoute()` for the root layout, and `Link` props gaining typed `params?: RouteParamsOf<To>` derived from the route's params schema (schema numbers accept both `42` and `"42"`).
- **TanStack-style layout auto-fix** — the dev topology watcher verifies every route file's `.config` against the file-system tree and rewrites missing or misplaced `layout` references (plus a default `mode: "ssr"`), inserting the import when needed. Idempotent by construction and safe: content edits never retrigger the watcher.
- **Hot-added routes served without restart** — the topology watcher rebuilds the native renderer in place (route matcher swap) and the global NOT_FOUND handler consults the fresh renderer, so hot-added routes are served (~250 ms) and hot-removed routes 404 without restarting the dev server.
- **Stricter layout auto-import** — auto-import of parent layouts uses stricter and safer rules.
- **parentData conflict surfacing** — a child loader key that shadows a parent key with an incompatible type surfaces a readable branded error at the read site; same-name-same-type overrides stay legitimate. A dev-only warning fires when a deeper loader silently overwrites a key inherited from its layout chain. Loader keys `params`/`query`/`path` are rejected as they are overwritten by route context.

### Changed
- **Single route-type generator** — one shared `routeMapDeclaration()` generator (segment-based key with escaping) now backs `writeRouteTypes` (RouteMap + FurinCacheTags, atomic content-diff write); the plugin-side duplicate generator and its test are removed.
- **Incremental route-module cache** — route modules are re-evaluated only when their mtime changed (path→mtime cache), replacing the blanket cache-busting on every resolution.
- **Private route files ignored** — route discovery skips underscore-prefixed files and directories, so co-located `_components.tsx` files no longer become routes; the `_route` layout convention is preserved.
- **Documentation for the strict builder** — snippets declare complete `.config({ layout, mode })` with copy-paste-compilable imports, `defineRootRoute()` for root layouts, and prose updated from `config({ parent })` to `config({ layout })`.

### Fixed
- **React Doctor diagnostics** — all 25 warnings resolved: PostgreSQL migration uses `sql.file()` instead of `sql.unsafe(string)`; weather API fetches check `res.ok` before reading the body; `Promise.all` on independent PostgreSQL stream queries and several single-pass loops / cached lookups (perf); targeted CSS transitions instead of `transition-all` across examples and the scaffolder template.
- **React Doctor pre-commit gate runs offline** — the supply-chain (Socket.dev) and score network calls no longer hang commits on blocked networks; the full networked scan belongs to CI or manual runs.

## [0.3.0-alpha.1] — 2026-08-21

### Breaking
- **Strict public route types** — `RuntimeRoute`, `RuntimePage`, the obsolete `PageConfig`, and the phantom `RouteRef`/`route.ref` API have moved out of the public client contract. Route inference now uses hidden type-only symbols, accepts named loader-data interfaces without index signatures, hides deferred runtime metadata, and accepts readonly cache-tag arrays.
- **Minimum Bun version** — Bun 1.4.0 is now required to avoid a runtime crash when updating RSC content.
- **Explicit sync runtime** — `furinSync()`, `createSyncStreamPlugin()`, and active `furin({ sync })` configurations now require a shared runtime object. The `sync: true` and no-argument development shorthands, `MemorySyncAdapter`, and `MemorySyncNotifier` have been removed; `sync: false` remains available to disable sync explicitly. SQLite `:memory:` replaces the development storage implementation and remains rejected in production.
- **Consolidated sync adapter exports** — the unpublished adapter workspaces have moved into `@teyik0/furin/sync/postgres`, `@teyik0/furin/sync/redis`, and `@teyik0/furin/sync/sqlite`; no compatibility packages are published.

### Added
- **Native Furin DevTools** — development pages now receive a zero-config Shadow DOM panel automatically, with route discovery, correlated request and loader timings, ISR/SSG cache hit/miss/stale state, invalidations, sync-stream cursors, browser Resource Timing bundle sizes, and RSC/route payload sizes. A build-time instrumentation boundary keeps the panel, client asset, event hub, request context, marker strings, and internal snapshot/SSE transport out of production application bundles and compiled binaries. DevTools never exposes loader values and can be hidden or restored with `Cmd/Ctrl+Shift+.`.
- **SQLite sync adapter** — the `@teyik0/furin/sync/sqlite` subpath implements atomic leases, replay responses, and cursor catch-up with `bun:sqlite`. Its scope is `process-local` for memory databases and `host-local` for file-backed databases.
- **Distributed sync adapters** — the `@teyik0/furin/sync/postgres` and `@teyik0/furin/sync/redis` subpaths provide durable cross-replica idempotency, mutation leases, replay, and ordered change journals using Bun's native SQL and Redis clients. PostgreSQL ships an idempotent schema bootstrap and migration CLI; Redis also exports an independent best-effort notifier.
- **Injectable sync runtime** — `SyncAdapter` durable storage is separate from `SyncNotifier` wake-ups. The core includes cursor polling for safety, atomic mutation completion, lease renewal, and a common public adapter conformance suite.
- **Sync bundle isolation coverage** — build fixtures verify that core, SQLite, PostgreSQL, Redis, hybrid, and browser bundles contain only their imported backends from the single side-effect-free package.
- **Composite React Server Components** — `furin/rsc` now exports explicit RSC primitives for loader-returned server markup. `renderServerComponent()` transports server-rendered React output through SSR and SPA data responses, while `createCompositeComponent()` and `<CompositeComponent>` let client-owned `children`, component slots, and render props compose into server-owned markup without turning the whole route into client JavaScript.
- **Partial prerendering for personalized cached routes** — `createRoute({ requestLoader })` separates request-specific data from the public route loader. SSG/ISR routes can cache the public shell while streaming `requestData` per request under Suspense; pure static export rejects `requestLoader` because no request runtime exists.
- **RSC build graph and runtime guards** — Bun builds now emit the isolated Flight codec graph, enforce matching React / React DOM / React Server DOM versions, and provide `furin/server-only` plus `furin/client-only` imports for build-time graph boundary assertions.
- **RSC documentation and example route** — the rendering guide now documents composite RSC, request-scoped data, and the current tradeoffs against Next.js-style default Server Components. The task-manager example includes an `/rsc` route and production transfer-size comparison against the conventional ISR route.

### Changed
- **Production sync requires durable storage** — every environment now passes an explicit runtime. Production rejects process-local adapters, file-backed SQLite is supported for one machine, and PostgreSQL or Redis remains required across hosts.
- **Optimistic sync runs before network work** — `useSync()` applies its optimistic callback synchronously, while cursor-only notifications and coalesced catch-up keep UI response independent of network latency.
- **Route data transport now supports Flight payloads** — SSR and `/_furin/data` switch to the route-frame stream when loader data contains RSC sources, preserving nested/cyclic data, deferred values, and SPA navigation compatibility.
- **Build IDs cover server-rendered output more completely** — Bun and package target fingerprints now include route metadata, source contents, framework render pipeline inputs, and mounted-app prefixes so SSR-only changes trigger stale-deploy detection.
- **Core test execution uses Bun directly** — the root and core `test` scripts now run workspace Bun tests without the deleted shell harness, and DOM/browser test guidance documents when to opt into `happy-dom` or WebView.
- **Yuku parser packages upgraded** — `yuku-parser` and `@yuku-toolchain/types` moved to `0.6.1`; the parser dependency architecture test now verifies the direct parser dependency without pinning the exact patch in the assertion.

### Fixed
- **Build reliability** — paths produced by `staticParams()` are now validated before client bundling or output-directory creation, and long-running build adapter tests signal completion explicitly under Bun's parallel runner.
- **Collision-free deferred metadata** — `defer()` now uses one internal runtime symbol for branding, removing unsafe type assertions while preserving user loader fields named `__isDeferred`.
- **Sync invalidation durability** — synced handlers now preserve manual `revalidatePath()` and `revalidateTag()` results alongside declarative invalidations in the durable change journal without duplicating identical paths.
- **PostgreSQL idempotency key bounds** — the PostgreSQL sync adapter now stores fixed-size SHA-256 mutation keys, preventing long request paths or idempotency keys from exceeding btree index-entry limits.
- **SQLite cursor precision** — SQLite sync streams now preserve exact 64-bit cursors beyond JavaScript's safe-integer range, preventing rounded cursors from losing or duplicating retained changes.
- **Sync adapter durable invariants** — SQLite now rejects succeeded mutation rows without replay data, preserves renewed in-progress leases past mutation-retention expiry, and reports SQLite failures as rejected promises; PostgreSQL migration reruns now add the replay-data check to existing tables.
- **Sync stream catch-up reliability** — SSE `open` is now the single post-connect catch-up trigger, preventing duplicate requests without allowing a failed earlier attempt to suppress recovery.
- **Distributed sync validation hardening** — third-party GitHub Actions in the database-backed validation workflow are pinned to reviewed commit SHAs.
- **React Doctor diagnostics** — docs search now lets TanStack Query schedule index fetching without effect-driven refetches, and the task-manager example respects reduced-motion preferences for animated UI.
- **Distributed sync correctness** — reconnects now catch up without relying on a new SSE notification; notifier subscriptions and polling are race-safe; lease renewal continues during slow adapter calls; SQLite and Redis cursors, retention, snapshots, and replay expiry follow adapter invariants; and PostgreSQL prevents incomplete replay rows.
- **Locale-independent build fingerprints** — route fingerprint sorting now uses code-unit ordering instead of locale-sensitive collation, preventing build-ID differences across host locales.
- **Static export route coverage** — dynamic SSG routes without usable `staticParams()` now fail the default static build instead of being silently omitted, and static build manifests now list rendered and skipped routes deterministically.
- **Scaffolder duplicate outputs** — project generation now fails before writing files when a template contains duplicate destination paths.
- **Sync refresh test coverage** — RouterProvider sync tests now exercise the full `EventSource` notification, `/_furin/sync/changes` catch-up, and current-page refresh flow, while SSE/RSC stream assertions use explicit operation timeouts.
- **Scaffolder path traversal guards** — template sources and generated destinations are now rejected when they escape the templates or target directory.
- **Client transform reliability** — server-only route properties are stripped only from Furin `createRoute()` and `route.page()` calls, including aliased imports and imported route bindings, without touching unrelated `.page()` calls.
- **Reserved loader metadata keys** — loader data fields starting with `__furin` now fail fast instead of colliding with framework transport metadata.
- **Ambiguous route discovery** — duplicate normalized route patterns and page-file / same-name-directory collisions now throw deterministic startup errors.
- **SPA data endpoint params validation** — `/_furin/data` now validates and coerces path params with the route `params` schema before running loaders, matching full SSR requests.
- **RSC and deferred route-frame streaming** — SSR and SPA data responses now stream deferred values through the route-frame transport, including deferred RSC resolution and rejection during hydration.
- **ISR cache query variants** — ISR and dev ISR caches now key entries by path and search params, preserve the search string during background revalidation, and clear every query variant during path revalidation.
- **ISR invalidation races** — in-flight background revalidation can no longer repopulate an entry after explicit invalidation, and pending revalidations are scoped per Furin instance.
- **Prefixed cache purges** — `revalidatePath()` now purges mounted apps by their physical prefixed URL instead of the logical app-local path.
- **PPR tag invalidation** — partial-prerender public-shell caches are instance-scoped, registered with the cache invalidator, and cleared by `revalidateTag()`.
- **Sync mutation replay bounds** — `furinSync()` now replays bounded `Response` bodies, rejects unbounded or oversized response bodies safely, and does not re-execute retries for unreplayable mutation responses.
- **Docs table-of-contents cleanup** — pending hash-scroll animation frames are cancelled on unmount, satisfying React effect cleanup checks.

## [0.2.0-alpha.5] — 2026-07-12

### Added
- **Multi-instance mounting with `prefix`** — several `furin()` apps can now be composed into one Elysia server, each under its own mount prefix: `new Elysia().use(await furin({ pagesDir: "./src/pages" })).use(await furin({ pagesDir: "./src/admin", prefix: "/admin" }))`. Pages, framework endpoints (`/_furin/*`), client assets, and the client bundle's `basePath` all live under the prefix; mounting two different apps on the same prefix throws at startup.
- **Per-instance runtime state** — build IDs, SSG/ISR/dev-loader caches, HTML templates, auto-invalidate registries, and sync streams are now scoped to the owning furin instance (requests are bound to their instance by path via the request-scope wrap). `revalidatePath`/`revalidateTag` intentionally stay cross-app so shared-data invalidation keeps working; sync publications notify every sync-enabled app.
- **Multi-app builds** — `furin build` detects every `furin({ pagesDir, prefix })` call in the server entry (or takes an explicit `apps` list in `furin.config.ts`) and produces one client bundle per app (`client/`, `client-admin/`, …) plus a single server artifact, including `--compile`/`--compile embed`.
- **`furin build --target package`** — builds an app as a publishable prebuilt Elysia plugin: a self-registering `register.js` (page modules bundled, all node_modules external), a `createFurinApp()` factory, and the app's client assets. Hosts compose micro-frontends with `.use(await createFurinApp())`; monorepo dev keeps live HMR through the same factory.
- **`furin({ clientDir })` option** — production apps (notably packaged ones) can point at an explicit client-assets directory instead of relying on auto-resolution.
- **Multi-instance documentation** — new "Multi-Instance & Micro-Frontends" guide covering prefixes, isolation semantics, multi-app builds, and packaged apps.

### Changed
- **Prefixed instances render their own 404** via an instance-scoped catch-all; the root-mounted app keeps the historical global NOT_FOUND handler (a parent `.onError` registered before `.use(furin)` still wins).
- **furin's lifecycle hooks no longer use global scope** — they stay local to the mounted instance so they can't leak onto sibling apps in the same server.
- In multi-instance dev, each app writes its generated files to its own `.furin/<prefix>` directory; `furin-env.d.ts` (typed links) is generated by the root app only.

## [0.2.0-alpha.4] — 2026-06-28

### Added
- **Replayable, idempotent sync mutations** — every mutation handled by `furinSync()` now requires an `Idempotency-Key`, stores its successful response, and replays that response when the same request is retried. Reusing a key with a different payload or while the original request is still running returns `409`; routes with non-replayable effects can opt out with `sync: false`.
- **Cursor-based sync catch-up** — the SSE stream now announces cursors while `/_furin/sync/changes` returns ordered invalidations missed during disconnects. The client catches up after reconnecting and falls back to a full layout refresh when retained history is no longer sufficient.
- **Sync adapter foundation** — the sync engine now has a strict adapter contract for mutation replay, ordered change history, and subscriptions. The built-in in-memory adapter retains up to 1,000 changes and 10,000 mutations for 24 hours; its state remains process-local and is lost on restart.
- **Replayable sync documentation** — API, configuration, caching, and package documentation now describe idempotency keys, automatic mutation synchronization, opt-out cases, catch-up behavior, and the limitations of the in-memory adapter.

### Changed
- **Mutations are synchronized by default under `furinSync()`** — non-`GET`/`HEAD`/`OPTIONS` routes no longer need an explicit sync declaration. The optional `sync` route object is only needed to declare cache invalidations, and `SyncRouteOption` is now exported for typed integrations.

### Fixed
- **Superseded navigation aborts** — aborts from an older navigation no longer surface as errors after a newer navigation has taken over.
- **Deferred refresh cancellation** — deferred NDJSON and SSR streams now stop cleanly when a sync refresh is superseded, without leaking abort errors or stale results.
- **Coalesced refresh invalidations** — invalidations received while a refresh is already in flight are preserved and applied by the follow-up refresh instead of being dropped.

## [0.2.0-alpha.3] — 2026-06-27

### Added
- **Live mutation sync engine** — `furin({ sync: true })` mounts an internal Server-Sent Events stream at `/_furin/sync` and injects the client runtime automatically. A custom stream path remains available for constrained reverse-proxy deployments.
- **`furinSync()` Elysia plugin** — API mutations can declare path or tag invalidations through a typed `sync` route option. Successful mutations broadcast those invalidations to connected browsers while keeping regular Elysia routes and Eden Treaty as the public API contract.
- **`useSync()`** — new client hook exported from `@teyik0/furin/client` adds an `Idempotency-Key` to typed mutation calls and provides focused `optimistic`, `onSuccess`, and `onError` callbacks with rollback support.
- **Automatic live refreshes** — the router listens for sync invalidations, clears affected prefetch entries, and refreshes the current page when its path or layout data becomes stale.

### Fixed
- **Per-instance sync stream isolation** — Furin instances and custom stream paths no longer share subscribers or broadcast invalidations across application boundaries.
- **Failed mutation retries** — failed mutations no longer consume their idempotency key, allowing a corrected retry to execute normally.
- **Windows path handling** — build and dev-server path normalization now works with Windows drive-letter and separator conventions; related temporary-app and segment-boundary tests are portable across platforms.

## [0.2.0-alpha.2] — 2026-06-13

### Added
- **`useSearch`** — new hooks exported from `@teyik0/furin/search` for reading and mutating URL query params with full type safety. `const [search] = useSearch("/products")` returns the server-resolved query object for the current route. `const [_, setSearch] = useSearch("/products")` patches the current search and navigates to the updated URL (push or replace). Both are typed from the generated `furin-env.d.ts` route manifest.
- **Route-chain query schema merging** — when a route chain contains multiple `query` schemas (e.g. a layout `_route.tsx` with `query: t.Object({ sort: t.String() })` and a page with `query: t.Object({ page: t.Number() })`), the generated `furin-env.d.ts` merges them into a single `{ sort?: string; page?: number }` search type for that route. `mergeRouteSchemas` now validates that all chained schemas are TypeBox objects (throws a clear error if a non-TypeBox schema is mixed in the chain).
- **Default-value fields are present in generated types** — query fields declared with `t.Optional(t.String({ default: "all" }))` (or any non-null `default`) are emitted as required properties in `furin-env.d.ts`. The runtime still validates them as optional, but the type system reflects the guaranteed presence after Elysia validation applies the default.

## [0.2.0-alpha.1] — 2026-06-10

### Added
- **Client-side `evlog` logging is now opt-in** — `furin.config.ts` supports `clientLogging: true` to ship structured evlog events from the browser. Previously enabled by default; now disabled by default to reduce bundle size for apps that do not need it.
- **Real error messages in dev when no `error.tsx`** — if a route has no custom `error.tsx` boundary, the dev-mode error page now surfaces the actual error message and stack trace instead of the generic fallback.

### Changed
- **Core restructured into `server/`, `client/`, and `shared/` directories** — all source files in `packages/core/src` are now organized by runtime boundary. This replaces the previous flat layout and makes it immediately obvious which code runs where.
- **Enforced import layering** — CI and a test guard (`test(core): enforce server->client->shared layering`) prevent `server/` from importing `client/` or `shared/` from importing either. The `build.ts` file is the only allowed bridge.
- **`furin.ts` relocated to package src root** — the main library entry point is now at `packages/core/src/furin.ts` for clearer path resolution.
- **Extracted shared HTML route-cache factory** — deduplicated cache construction logic between SSR and ISR render paths.
- **Extracted shared shell-error fallback** — the server-side shell recovery when `renderToReadableStream` throws is now a single shared helper.
- **Deduped ISR ETag formatting** — ETag string construction is now centralized.
- **Migrated `react-doctor` config to TypeScript** — with path remapping for cleaner type checking.

### Fixed
- **Docs search dialog** — `useQuery` results are now destructured correctly in the search dialog component.
- **Yuku parser upgrade** — upgraded to a version with better TypeScript types, removing manual type workarounds.
- **CI and test flakiness** — multiple review comment fixes and CI stability improvements.

## [0.1.0-alpha.15] — 2026-05-24

### Added
- **`defer()` in layout loaders** — `createRoute({ loader })` can now return `defer({...})`. Deferred fields from layouts and pages are streamed together over a single transport (SSR `<script>` chunks or `/_furin/data` NDJSON), letting a layout flush its shell (nav, sidebar) while a slow widget streams in. The previous v1 restriction that fail-fast'd a deferred layout loader is removed.

### Fixed
- **Tag-based revalidation now survives SPA navigation** — `/_furin/data` (the SPA loader-fetch endpoint) did not re-register the route's `tags` after running its loader, so the first mutation would invalidate the path and drop its tag mapping while subsequent mutations on the same tag found no path and the `x-furin-revalidate` header was silently omitted. The data endpoint now registers loader tags on every successful run, mirroring the full-HTML render path.
- **Cross-map cleanup on layout/page key collision** — when a layout returned `defer({stats: Promise})` and the page returned `{stats: 42}` (or vice-versa), both the sync and deferred maps kept their entry for the same key, so the wire carried two contradictory values. The later loader now drops any stale entry from the opposite map.
- **`furin-env.d.ts` entries are now sorted deterministically** — generated route manifest entries are sorted by pattern to prevent non-deterministic diffs across rebuilds.
- **String HTTP status handling** — the router now correctly normalizes string status codes (e.g. `"404"`) to numbers before rendering error boundaries.
- **`react-doctor` diff base branch** — corrected the base branch reference for `react-doctor` automated review diffs.
- **Registry and runtime fixes** — PR review fixes across the route registry, runtime error handling, and test suite stability.

## [0.1.0-alpha.14] — 2026-05-24

### Added
- **`defer()` and `<Await>`** — Streaming loader data with deferred promises. Loaders can return `defer({ slow: slowPromise })` and the page renders immediately with a fallback. `<Await resolve={slow} fallback={<Loading />}>` unwraps the promise when it resolves. Uses NDJSON streaming for SSR/ISR with automatic client-side hydration of deferred chunks.
- `useAsyncError()` and `useAsyncValue()` hooks for reading deferred promise states inside `<Await>` error boundaries and children.
- **Deferred SSR chunks now stream in settle order** — `renderSSR` emitted deferred resolution `<script>`s in loader-declaration order, so a fast field was held hostage by a slow sibling. Chunks are now flushed as each Promise settles.
- **SPA navigation title comes from `head()`** — the `/_furin/data` endpoint now resolves the page title server-side and ships it as `__furinTitle`. A loader returning a plain `title` field no longer hijacks `document.title`; `head()` is the single source of truth.

### Fixed
- **`defer()` brand no longer leaks into props** — the internal `__isDeferred` marker was surfacing as a typed component / `head()` prop. It is now stripped from the inferred loader-data type.
- **Parent-deferred fields are now typed as `Promise<T>` for descendants** — `PromisifyData<T>` previously double-wrapped a parent loader's deferred field into `Promise<Promise<T>>`, forcing callers into a redundant `await await ctx.field`. The type now mirrors the existing JS Promise-chaining auto-flatten so a single `await` is sufficient — simplified to `Promise<Awaited<T[K]>>`. No runtime change.
- `rebuildDevRoute` now recomputes route mode (SSR/SSG/ISR) on every dev request after HMR re-import, so toggling `revalidate` or adding/removing a loader takes effect immediately without a server restart.
- Loaders that throw a `Response` (e.g. redirect) now correctly trigger the error boundary instead of silently failing during SPA navigation.
- `evlog` path logging, DCE transform `JSXIdentifier` handling, static SPA navigation edge case, and test flakiness.

## [0.1.0-alpha.13] — 2026-05-03

### Added
- Scaffolder build process now uses the `yuku` parser instead of `oxc-parser` for faster server/build scanning and template transformation.

### Fixed
- `scan-server` now correctly detects `.d.ts` files, pre-transpiles TS/TSX with `Bun.Transpiler` before parsing, and surfaces the first actual error diagnostic instead of treating warnings as errors.
- `transform-client` no longer logs warnings as errors when using `deadCodeElimination` or `transformForClient`.
- `<Link>` active-state comparison now normalizes both sides with `normalizeHref` and skips `isActive` for absolute URLs.
- `normalizeHref` is now applied to SSR `currentHref` assignments, preventing hydration mismatches between server and client.
- Build process now emits `dist/internal.js` and `dist/runtime-env.js` as standalone bundles so compile-entry imports succeed at runtime.
- Build process now ensures `dist/render` and `dist/build` directories exist via `mkdirSync` before copying, removing a fragile implicit dependency on tsc `.d.ts` emission order.
- Windows path normalization in build entry template so `endsWith` checks and module paths work correctly on Windows.
- `.d.ts` files are now skipped entirely during server scanning instead of being misclassified as JavaScript.

## [0.1.0-alpha.12] — 2026-05-03

### Fixed
- Trailing-slash regex in generated hydration entry now strips multiple consecutive trailing slashes (`///`) instead of just one.
- `MdxLink` wrapper in docs app now correctly treats relative MDX links as internal and enforces `rel="noopener noreferrer"` on external anchors.
- `revalidatePath` signature restored to accept a single argument (default `"page"`) for backward compatibility.
- `<Link>` now handles absolute URLs correctly and prevents navigation on disabled links.
- `shouldInterceptClick` test helpers no longer rely on implicit default parameters.
- Cache invalidator registration is now re-registered after `__resetCacheState()` and `__resetDevLoaderCacheState()` to prevent cache leaks in test environments.

### Changed
- Router provider extracted into its own module (`refactor: extract router provider`).
- Unified cache invalidation logic — root path is always included in CDN purge set alongside descendant paths.
- `RouterProvider` props (`autoRefresh`, `basePath`, `defaultPreload`, `defaultPreloadDelay`, `defaultPreloadStaleTime`, `prefetchCacheSize`) are now required instead of optional.

## [0.1.0-alpha.11] — 2026-04-30

### Added
- **Dev cache invalidation for SSG and ISR routes** — `revalidatePath()` now also clears the dev-mode loader data caches, so mutations immediately reflect in the browser without waiting for the revalidate window.
- **ISR support in dev mode** — dev server now caches ISR loader data with proper freshness tracking, matching production behaviour.
- **Dev invalidator watches nested `pages/` directories** — source-file mtime tracking now covers all nested layout and page files, preventing stale data after edits in deeply nested routes.

### Fixed
- ISR HMR loader not serving fresh data after a loader-bearing route was hot-reloaded.
- ISR cache key collision between routes with identical URL paths but different root directories.
- Various review fixes from automated and human code review (trailing-slash normalization, click interception, MDX link security).

## [0.1.0-alpha.10] — 2026-04-20

### Added
- **Segment-level error and not-found boundaries** — `error.tsx` and `not-found.tsx` conventions at any directory under `src/pages/` catch errors and missing content for every route that passes through that segment. Root-level `src/pages/error.tsx` and `src/pages/not-found.tsx` catch everything else.
- **`FurinErrorBoundary` and `FurinNotFoundBoundary`** — React class-component boundaries that catch loader and render errors at the segment level. `FurinErrorBoundary` computes a digest at catch time, supports `onReset`/`resetKey`, and lets `FurinNotFoundError` bubble up to the nearest not-found boundary.
- **`notFound(options)` helper** — throw `notFound({ message, data })` from any loader to render the nearest `not-found.tsx` with status `404`.
- **Error digests** — every caught error receives a deterministic 10-hex-char digest (e.g. `00a3f2b9c1`). The same digest is logged server-side next to the full stack trace so support can correlate user reports without leaking internals to the browser.
- **`ErrorProps` and `NotFoundProps` types** exported from `@teyik0/furin` for custom boundary components.
- **Default styled fallback screens** — built-in `500 — ERROR` and `404 — NOT FOUND` pages with inline styles (no CSS dependency), a digest code display, and a "Try again" button that re-runs loaders.
- **SPA 404 inline rendering** — when client-side navigation hits an unmatched URL, the router detects `__furinStatus: 404` in the fetched HTML and renders the not-found UI inline instead of forcing a full-page reload.
- **Segment boundaries** — each `ResolvedRoute` carries a `segmentBoundaries` chain ordered shallow→deep, mirroring the Next.js app-router model. The client uses this chain to interleave `FurinErrorBoundary` / `FurinNotFoundBoundary` wrappers at the exact same nesting levels as the server.
- **Client-side boundary interleaving** — `buildPageElement` (client) and `buildElement` (server) both wrap the page subtree with boundaries at the depths declared in `segmentBoundaries`, guaranteeing identical React trees for hydration.
- **Prefetch cache with stale-while-revalidate** — `RouterProvider` maintains an in-memory prefetch cache keyed by logical href. Entries expire after `preloadStaleTime` (default 30 s). The `prefetch` function preloads both the HTML payload and the JS chunk in parallel.
- **Stale-deploy detection** — each production build has a build ID injected into `index.html` and emitted as `X-Furin-Build-ID`. If the client detects a mismatch during SPA navigation, it triggers a full-page reload instead of mounting stale components.
- **Scroll restoration** — manual scroll restoration with `history.state` keys. Scroll positions are saved to `sessionStorage` on navigation and restored on back/forward. Hash fragments scroll to the target element after React paint.
- **`applyRevalidateHeader` and `shouldAutoRefreshPath`** — client utilities that process the `X-Furin-Revalidate` header to invalidate prefetch caches and optionally auto-refresh the current page.
- **Error Handling documentation** — new `/docs/error-handling` page covering `error.tsx`, `not-found.tsx`, `notFound()`, digests, root fallbacks, SPA 404 handling, and ISR error behavior.
- **Observability for catch-all 404s** — `renderRootNotFound` now emits a structured `useLogger().set()` entry with `furin: { render: "not-found", action: "catch_all", path }` before rendering the SPA 404 shell. When the dev-mode loopback template request fails, the swallowed error is logged as `furin: { render: "not-found", action: "dev_template_fallback", error }` so template outages are visible.
- **ISR non-200 branch shell recovery** — the non-200 ISR path in `handleISR` now mirrors the SSR shell-recovery behaviour: if `renderToReadableStream(element)` throws (e.g. a broken user `error.tsx` component), it falls back to `buildErrorElement(undefined, ...)` (the built-in `DefaultErrorComponent`) so the ISR response cannot crash entirely.
- **Structured logging for non-200 ISR responses** — after a non-200 ISR render (404 or 500), `handleISR` logs `furin: { render: "isr", route, cache: "miss", render_ms, digest?, status }` so ISR misses are observable even when they do not hit the 200 path.

### Changed
- `computeErrorDigest` now uses a platform-neutral FNV-1a implementation instead of `Bun.hash`, so error digests work correctly in both server and client environments.
- `prepareRender` now requires both `basePath` and `throwOnFailure` arguments explicitly — no optional or defaulted parameters.
- `notFound(options)` and `FurinNotFoundError.constructor(options)` now accept `NotFoundOptions | undefined` explicitly. Callers must pass the value or `undefined` deliberately.
- `loadProdRoutes` now requires `CompileContext` to include `rootConventions` and `routeMetadata`. Production builds fail fast with a clear error if boundary metadata is missing, preventing silent drops of error/not-found conventions.
- `handleISR` non-200 render logic extracted to a dedicated `renderISRNon200` helper to keep the public function under the cyclomatic-complexity threshold.

### Fixed
- **Public error message sanitization** — the built-in default error screen shows a generic message (`"Something went wrong"`) for untrusted errors. Custom `error.tsx` components still receive the raw `error.message`. `error.digest` is always exposed for support correlation.
- **ISR fallback renders are no longer cached** — when an ISR cache miss results in a loader error or `notFound()`, the response is returned with the correct status (`404`/`500`) and conservative `Cache-Control` headers. The in-memory ISR cache is not populated, so the next request re-attempts the render.
- **`classifySpaResponse` misclassification** — server errors that happened to carry `__furinStatus` in the body are no longer incorrectly treated as not-found. The 404 branch is now guarded by the HTTP status being `2xx` or `404`.
- **Hydration not-found mismatch** — when a matched route's loader throws `notFound()`, the hydration entry now passes the not-found payload into `initialNotFound` instead of `undefined`, so the client hydrates into the correct 404 state.
- **`buildErrorElement` leak** — the default error component no longer receives raw error messages. Custom error components continue to receive raw messages via `errorMessageOf`.
- **`refreshLayoutChain` index drift with gap directories** — directories without a `_route.tsx` file were previously skipped with `isModuleNotFoundError`, but the old code used positional parity (`chainIdx = i + 1`) between `layoutPaths` and `chain`, causing layout/loader updates to be applied to the wrong chain entries. The loop now tracks `chainIdx` independently and only advances it when a `_route.tsx` import succeeds, preventing HMR layout corruption in nested routes with intermediate directories that do not declare a `_route.tsx`.
- **`resolveMode` treated `revalidate: 0` as SSR** — an explicit `revalidate: 0` on a route config or page object now correctly resolves to `"isr"` instead of falling through to `"ssr"`. `revalidate: 0` is valid ISR (no CDN caching, always re-render).

## [0.1.0-alpha.9] — 2026-04-18

### Added
- **Structured logging** — `evlog` is now wired in on both sides of the stack with no setup required. `log` is injected directly into the loader context (`({ params, log }) => ...`) and resolves the correct logger for every rendering mode: request-scoped wide event for SSR, detached `createLogger()` for ISR background revalidation and SSG pre-renders, no-op outside any context.
- `log: RequestLogger` added to `RouteContext` — fully typed, available via destructuring in all loaders.
- Drain adapters documented: Datadog, Axiom, OTLP, Sentry, HyperDX, Better Stack, PostHog, filesystem.

### Fixed
- `useLogger()` from `evlog/elysia` throws during ISR background revalidation and SSG pre-renders (evlog ALS is empty outside a live request). Furin now provides a `context-logger` fallback chain: live request → synthetic render scope → no-op. The error no longer crashes background renders.
- `mergeRouteSchemas` now preserves Object-level TypeBox options (`additionalProperties`, `$id`, `description`, etc.) when merging parent and child query/params schemas — previously only `properties` were kept.
- `scrollRestoration` is now restored to its prior value on `RouterProvider` unmount instead of unconditionally resetting to `"auto"`.

## [0.1.0-alpha.8] — 2026-04-18

### Fixed
- macOS binary code signing for compiled Bun executables (`--compile`)
- Static build target and HMR stability improvements
- Hydrate file now hashed during build to prevent stale caching on immutable assets

## [0.1.0-alpha.7] — 2026-04-12

### Added
- `knip` integration for dead-code detection

### Fixed
- Type system edge case when a route function has an explicit return type annotation
- Build output order corrected for server + client assets

## [0.1.0-alpha.6] — 2026-04-07

### Added
- ISR revalidation and caching support in `createRoute()`
- `apps/scaffolder` — `bun create furin@latest` scaffolder CLI, including `--template full` (shadcn/ui starter)
- Task-manager example app with Suspense boundaries

### Fixed
- Security improvements in server request handling
- Better resolution of the `public/` directory
- Miscellaneous bugfixes across SSR and build paths

## [0.1.0-alpha.5] — 2026-04-01

### Added
- Weather example application

## [0.1.0-alpha.4] — 2026-03-27

### Changed
- Package renamed to `@teyik0/furin` (scoped npm package)
- Project renamed from `furinjs` to `furin`

### Added
- Dev workflow improvements

## [0.1.0-alpha.3] — 2026-03-15

### Added
- `furin build` CLI with `--target bun` and `--target static` support
- `--compile` flag for producing self-contained Bun binaries (`server` and `embed` modes)
- `furin.config.ts` with `defineConfig()` for plugins and config

## [0.1.0-alpha.2] — 2026-03-09

### Added
- Split-chunk hydration: per-route bundles to reduce initial JS payload
- Extended `RouteContext` with full Elysia context (headers, store, decorators…)

### Changed
- Dev mode now uses Bun's native HTML bundler — no more custom HMR server, single process

### Fixed
- Various stability fixes in dev mode and routing

## [0.1.0-alpha.1] — 2026-02-21

### Added
- File-based routing from `src/pages/`
- Nested layouts with `_route.tsx`
- SSR, SSG, and ISR rendering modes via `createRoute()`
- Typed `params`, `query`, loader data, and `<Link />` search objects
- `RouterProvider`, `useRouter`, and `<Link />` with preload strategies (`intent`, `viewport`, `render`)
- SPA navigation with `history.pushState` and `popstate` support
- `writeRouteTypes()` generating `furin-env.d.ts` for per-route type inference
- Bun-native HMR with React Fast Refresh — single process, no Vite

[Unreleased]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.13...HEAD
[0.9.0-alpha.13]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.12...v0.9.0-alpha.13
[0.9.0-alpha.12]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.11...v0.9.0-alpha.12
[0.9.0-alpha.11]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.10...v0.9.0-alpha.11
[0.9.0-alpha.10]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.9...v0.9.0-alpha.10
[0.9.0-alpha.9]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.8...v0.9.0-alpha.9
[0.9.0-alpha.8]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.7...v0.9.0-alpha.8
[0.9.0-alpha.7]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.6...v0.9.0-alpha.7
[0.9.0-alpha.6]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.5...v0.9.0-alpha.6
[0.9.0-alpha.5]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.4...v0.9.0-alpha.5
[0.9.0-alpha.4]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.3...v0.9.0-alpha.4
[0.9.0-alpha.3]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.2...v0.9.0-alpha.3
[0.9.0-alpha.2]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.1...v0.9.0-alpha.2
[0.9.0-alpha.1]: https://github.com/teyik0/furin/compare/v0.9.0-alpha.0...v0.9.0-alpha.1
[0.9.0-alpha.0]: https://github.com/teyik0/furin/compare/v0.8.0-alpha.0...v0.9.0-alpha.0
[0.8.0-alpha.0]: https://github.com/teyik0/furin/compare/v0.7.0-alpha.3...v0.8.0-alpha.0
[0.7.0-alpha.3]: https://github.com/teyik0/furin/compare/v0.7.0-alpha.2...v0.7.0-alpha.3
[0.7.0-alpha.2]: https://github.com/teyik0/furin/compare/v0.7.0-alpha.1...v0.7.0-alpha.2
[0.7.0-alpha.1]: https://github.com/teyik0/furin/compare/v0.6.0-alpha.1...v0.7.0-alpha.1
[0.4.0-alpha.2]: https://github.com/teyik0/furin/compare/v0.4.0-alpha.1...v0.4.0-alpha.2
[0.4.0-alpha.1]: https://github.com/teyik0/furin/compare/v0.3.0-alpha.1...v0.4.0-alpha.1
[0.3.0-alpha.1]: https://github.com/teyik0/furin/compare/v0.2.0-alpha.5...v0.3.0-alpha.1
[0.2.0-alpha.5]: https://github.com/teyik0/furin/compare/v0.2.0-alpha.4...v0.2.0-alpha.5
[0.2.0-alpha.4]: https://github.com/teyik0/furin/compare/v0.2.0-alpha.3...v0.2.0-alpha.4
[0.2.0-alpha.3]: https://github.com/teyik0/furin/compare/v0.2.0-alpha.2...v0.2.0-alpha.3
[0.2.0-alpha.2]: https://github.com/teyik0/furin/compare/v0.2.0-alpha.1...v0.2.0-alpha.2
[0.2.0-alpha.1]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.15...v0.2.0-alpha.1
[0.1.0-alpha.15]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.14...v0.1.0-alpha.15
[0.1.0-alpha.14]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.13...v0.1.0-alpha.14
[0.1.0-alpha.13]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.12...v0.1.0-alpha.13
[0.1.0-alpha.12]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.11...v0.1.0-alpha.12
[0.1.0-alpha.11]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.10...v0.1.0-alpha.11
[0.1.0-alpha.10]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.9...v0.1.0-alpha.10
[0.1.0-alpha.9]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.8...v0.1.0-alpha.9
[0.1.0-alpha.8]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.7...v0.1.0-alpha.8
[0.1.0-alpha.7]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.6...v0.1.0-alpha.7
[0.1.0-alpha.6]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.5...v0.1.0-alpha.6
[0.1.0-alpha.5]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.4...v0.1.0-alpha.5
[0.1.0-alpha.4]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.3...v0.1.0-alpha.4
[0.1.0-alpha.3]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.2...v0.1.0-alpha.3
[0.1.0-alpha.2]: https://github.com/teyik0/furin/compare/v0.1.0-alpha.1...v0.1.0-alpha.2
[0.1.0-alpha.1]: https://github.com/teyik0/furin/releases/tag/v0.1.0-alpha.1
