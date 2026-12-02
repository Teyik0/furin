<div align="center">
  <img src="https://raw.githubusercontent.com/teyik0/furin/main/apps/docs/public/furin-logo.webp" alt="Furin" width="120" />
  <h1>Furin</h1>
  <p>React meta-framework powered by Elysia and Bun — file-based routing, SSR, SSG, ISR, and full TypeScript inference.</p>

  <a href="https://www.npmjs.com/package/@teyik0/furin"><img src="https://img.shields.io/npm/v/%40teyik0%2Ffurin?style=flat-square&logo=npm&color=orange" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@teyik0/furin"><img src="https://img.shields.io/npm/dm/%40teyik0%2Ffurin?style=flat-square&color=orange" alt="npm downloads" /></a>
  <a href="https://github.com/teyik0/furin/blob/main/LICENSE"><img src="https://img.shields.io/github/license/teyik0/furin?style=flat-square" alt="License" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/bun-%3E%3D1.4.0-f5d147?style=flat-square&logo=bun&logoColor=black" alt="Bun" /></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" /></a>
</div>

---

## Quick Start

```bash
bun create furin@latest my-app
cd my-app
bun install
bun run dev
```

For the shadcn/ui starter:

```bash
bun create furin@latest my-app --template full
```

## Documentation

Full API reference, rendering modes, routing, and deployment guides at **[teyik0.github.io/furin](https://teyik0.github.io/furin/)**.

Live queries also support continuous subscriptions outside React with
`createSyncClient` from `@teyik0/furin/sync/client`. See the complete Bun example,
authentication contract and shutdown behavior in the
[sync guide](https://teyik0.github.io/furin/docs/sync#continuous-subscriptions-outside-react).
For a consumer in the same Bun process, `createLocalSyncClient({ app, sync })`
from `@teyik0/furin/sync` follows `treaty(app)` live queries without a listener or socket.

## Web development listener

`furin dev --web` honors a source-owned Elysia `.listen(...)` and awaits its startup hooks. Export the app as default or as `app` if it does not listen during import; the CLI supplies `127.0.0.1:3000` for that form. An explicit `--port` takes priority over `PORT` and changes only the listener port, preserving other options. Release resources in `.onStop()`: hot replacement and cancellation await `app.stop(true)` before replacing/exiting the application. Source-owned listeners should sit outside `import.meta.main`; standalone signal handlers can stay guarded. Desktop-configured applications can use the [web owner bootstrap](https://github.com/teyik0/furin/blob/main/packages/electrobun/README.md#development-and-production) without launching a native host.

## Importable Bun application

`furin build --target bun --output app` builds `.furin/build/bun/app.js` for a
host that imports the application into its own Bun process. The default export
is the composed Elysia application; importing it does not start a listener or
invoke the source entry's `startServer`. Existing named exports (`onShutdown`,
`port`, `idleTimeout`, and `startServer`) remain available to the host.

```ts
const { default: app, onShutdown } = await import("./.furin/build/bun/app.js");
app.listen(0); // The host owns startup and shutdown.
// When shutting down: await onShutdown?.(); await app.stop();
```

Export the Elysia app as default from `src/server.ts` and guard source startup
with `if (import.meta.main) { app.listen(port); }`. Arbitrary source import side
effects are not removed. Move the **whole** Bun output directory with its
`client/` and optional `public/` assets, not just `app.js`.

The equivalent configuration is `bun: { output: "app" }` in `furin.config.ts`.
The build API accepts `bun: { output: "app" }` alongside `target: "bun"`.
Its Bun target manifest sets `appPath` to the importable artifact and
`serverPath` to `null`. Without `output`, or with `output: "server"`, the normal
listening `server.js` output remains unchanged. Explicit output is Bun-only;
`output: "app"` cannot be combined with binary `compile` modes.

## Replayable mutations

Install `furinSync(sync)` on an Elysia API plugin to make mutations idempotent and replayable by default, and pass the same explicit runtime to `furin({ sync })`. Send an `Idempotency-Key` on every mutation handled by `furinSync()`; routes using `idempotent: false` or `furinInvalidate()` without `furinSync()` do not require one. Use `idempotent: false` for payments, uploads, streams, and other non-replayable effects: their invalidations still apply and broadcast. SQLite `:memory:` is available for development and tests but rejected in production. Use file-backed SQLite for one host, or PostgreSQL/Redis for multi-host replicas. Adapters ship as isolated `@teyik0/furin/sync/*` subpaths.

## Remote sync: Furin app + separate API

When an Elysia API owns the database, the session and every write, keep the
whole Sync runtime there and give the Furin app only its location. The app then
holds no adapter, database URL or sync secret.

```ts
// API — owns DATABASE_URL and the sync secret
import { furinSync, furinSyncStream } from "@teyik0/furin/sync";

new Elysia().use(furinSync(sync)).use(furinSyncStream(sync)).use(routes);
```

```ts
// Furin app — knows only API_URL and proxies /api/* to it
new Elysia()
  .all("/api/*", ({ request }) => {
    const url = new URL(request.url);
    return fetch(`${process.env.API_URL}${url.pathname.slice(4)}${url.search}`, request);
  })
  .use(await furin({ style: "nextjs", sync: { remote: "/api/_furin/sync" } }))
  .listen(3000);
```

`furinSyncStream(sync)` serves `HEAD|GET <sync.path>/events` (Server-Sent
Events) and `GET <sync.path>/changes`, authenticated by `sync.principal`, with
`401` for a signed-out principal. Browsers open `<remote>/events` and catch up
from `<remote>/changes`, so writes made outside the tab (AI tools, MCP clients,
webhooks, other users) refresh `.live` queries. `remote` may be a path from the
app origin (through a same-origin proxy) or an absolute URL; for the latter, list
the app with `furinSyncStream(sync, { origins: ["https://app.example.com"] })`
and make sure the session cookie reaches the API (`SameSite=None; Secure` when
the app and the API are on different sites).
Use `{ remote, transport: "poll", interval: 5000 }` where long-lived requests are
costly (serverless functions). See the
[sync guide](https://teyik0.github.io/furin/docs/sync#separate-api).
