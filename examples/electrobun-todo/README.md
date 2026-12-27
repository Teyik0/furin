# Relay — web and Electrobun todo app

A small task app demonstrating Furin's desktop integration: **the same pages, React components, loaders and API serve both the browser and the system WebView**.

```text
src/
  desktop.ts                 Native SDK menus/tray and getDesktopHost coordination
  server.ts                  Elysia root: desktopApp({window}) first, then the typed API and furin()
  sync.ts                    Furin Sync runtime (Drizzle adapter, single local principal)
  db/                        bun:sqlite + Drizzle client, schema and startup migrations
  api/                       /api plugin; modules/todos/{index,model,service}.ts
  lib/api.ts                 Isomorphic Eden client: in-process on the server, HTTP in the browser
  pages/                     root layout and the "/" page
  components/todo-app.tsx    UI: useMutation with optimistic cache.update
```

The page loader reads `api.todos.get.live()`. Every mutation invalidates `GET /api/todos`, so the
page refreshes in every open window, including the desktop one, without manual refresh code.

## Run

From the repository root:

```sh
bun install
cd examples/electrobun-todo
bun run dev
```

The `@teyik0/furin-electrobun/preload` registered in `bunfig.toml` hands `bun --hot` off to `furin dev`:
the hot worker serves the backend and launches the native shell as a separate process, which opens the
desktop window and an authenticated browser on that backend. Packaging settings live in `furin.config.ts`; the primary window lives in `server.ts`.

`desktop.build.bun.entrypoint` selects `src/desktop.ts` using Electrobun's keys.
In a packaged app the generated host loads it alongside the app module; in development it runs in the native shell,
and editing it relaunches only the shell. `.use(desktopApp({ window: ... }))` opens the native window after readiness;
no host launch call is needed.
This optional module imports the SDK through `electrobun/main`; server and browser modules
remain independent of native imports. `bun run generate` prepares the SDK and its
generated TypeScript paths before checking the app.

## Production

```sh
bun run build && bun run start   # web, port 3004
bun run build:desktop            # Electrobun app in .furin/electrobun
```

## Data

- Web: `.furin/todos.sqlite`.
- Desktop: `todos.sqlite` in `FURIN_APP_DATA_DIR`, set by the desktop host before importing the server.
- `FURIN_TODO_DATABASE` overrides the filename in both modes (tests use a shared in-memory database).

Schema changes go through Drizzle Kit (`drizzle.config.ts`):

```sh
bun run db:generate   # writes drizzle/<timestamp>_<name>/migration.sql from src/db/schema.ts
bun run db:studio     # browse the web database
```

`src/db/index.ts` imports each `migration.sql` as text and applies it with `migrate()` at startup, so bundled
web and desktop builds carry their migrations without shipping the `drizzle/` folder. Register every newly
generated migration there.

## Verify

```sh
bun run generate && bun check
bun run test
```

See the [integration package](../../packages/electrobun/README.md) for the server contract, packaging and limitations.

The independent `/api/desktop` plugin installs `desktopContext`. Its minimize action awaits the asynchronous `desktop.window.minimize()` and returns a typed 409 in web mode. Native menus/tray use the SDK directly; `getDesktopHost()` from `/host` exposes the original SDK objects. No native launch call or window declaration module is required.
