import type { BunPlugin } from "bun";
import { t } from "elysia";
import type { Static } from "typebox";
import type { FurinAdapter } from "./adapter/types.ts";

export type {
  AdapterApp,
  AdapterBuildOutput,
  AdapterCapabilities,
  AdapterPrerender,
  AdapterRoute,
  AdapterServerBundle,
  AdapterTargetManifest,
  FurinAdapter,
} from "./adapter/types.ts";

export const BUILD_TARGETS = ["bun", "vercel", "static", "package"] as const;

export type BuildTarget = (typeof BUILD_TARGETS)[number];

/**
 * Configuration for the `static` build target.
 * Produces a fully pre-rendered directory deployable to any static host
 * (GitHub Pages, Netlify, Surge.sh, …).
 */
export interface StaticExportConfig {
  /**
   * Sub-path prefix for GitHub Pages sub-path deployments.
   * e.g. "/furin" when the site is served at `https://user.github.io/furin/`.
   * Must start with "/" and have no trailing slash.
   * Default: "" (site served at root).
   */
  basePath?: string;
  /**
   * Behaviour when SSR or ISR routes are encountered during a static build.
   * - "error" (default): throw at build time with the list of incompatible routes.
   * - "skip": emit a warning and omit those routes from the output.
   */
  onSSR?: "error" | "skip";
  /**
   * Output directory for the static export.
   * Default: "dist".
   */
  outDir?: string;
}

const compileModeSchema = t.Union([t.Literal("server"), t.Literal("embed")]);
const compileOptionsSchema = t.Object(
  {
    /** Compile to machine code ahead of time, for the platform running the build. Needs Bun 1.5. */
    aot: t.Optional(t.Boolean()),
    /** `server` keeps assets on disk beside the executable, `embed` puts them in it. */
    mode: compileModeSchema,
    /** Remove the Bun and Node.js APIs the application never uses. Needs Bun 1.5. */
    trim: t.Optional(t.Boolean()),
  },
  { additionalProperties: false }
);
const routeStyleSchema = t.Union([t.Literal("nextjs"), t.Literal("tanstack")]);

export const configSchema = t.Object({
  /**
   * Multi-instance builds: one entry per mounted furin app. Overrides
   * `pagesDir` and the mounts found by evaluating the server entry. `prefix` must match the
   * `furin({ prefix })` the app is mounted with (`""`/absent = root).
   */
  apps: t.Optional(
    t.Array(
      t.Object({
        /** The app's `furin({ i18n })` locales and tags: an `apps` build does not evaluate the server entry. */
        i18n: t.Optional(t.Object({ locales: t.Array(t.String()), tags: t.Array(t.String()) })),
        pagesDir: t.String(),
        prefix: t.Optional(t.String()),
        /** The app calls `furin({ site })`: an `apps` build does not evaluate the server entry. */
        site: t.Optional(t.Literal(true)),
        style: routeStyleSchema,
      })
    )
  ),
  bun: t.Optional(
    t.Object({
      compile: t.Optional(t.Union([compileModeSchema, compileOptionsSchema])),
      output: t.Optional(t.Union([t.Literal("app"), t.Literal("server")])),
    })
  ),
  /**
   * Initialize the browser HTTP log drain in the hydration entry. Off by
   * default — enabling it adds `evlog/http` drain setup and points browser
   * events at `/_furin/ingest`. Server-side logging is unaffected (configured
   * via the `furin({ logger })` plugin option).
   */
  clientLogging: t.Optional(t.Boolean()),
  /** Optional integrations validate their own settings; core never loads a native SDK. */
  desktop: t.Optional(t.Object({}, { additionalProperties: true })),
  /**
   * Package barrels Bun should parse on demand in production client bundles.
   * Packages declaring `sideEffects: false` are optimized automatically.
   */
  optimizeImports: t.Optional(t.Array(t.String())),
  /** Single-app build: its pages directory, with `style`. Prefer `apps` or the server entry's mounts. */
  pagesDir: t.Optional(t.String()),
  /**
   * Module preloading. `routeChunks` (default true) makes `<HeadContent />`
   * emit `<link rel="modulepreload">` for the current route's chunks.
   */
  preload: t.Optional(t.Object({ routeChunks: t.Optional(t.Boolean()) })),
  /**
   * Enable Bun's native Rust React Compiler for production client bundles.
   * Enabled by default.
   */
  reactCompiler: t.Optional(t.Boolean()),
  rootDir: t.Optional(t.String()),
  serverEntry: t.Optional(t.String()),
  /** Emit private server source maps for error-tool uploads. Off by default. */
  serverSourceMaps: t.Optional(t.Boolean()),
  /** File-routing style of `pagesDir`: `"nextjs"` or `"tanstack"`. */
  style: t.Optional(routeStyleSchema),
  static: t.Optional(
    t.Object({
      basePath: t.Optional(t.String()),
      onSSR: t.Optional(t.Union([t.Literal("error"), t.Literal("skip")])),
      outDir: t.Optional(t.String()),
    })
  ),
  // plugins and targets omitted: TypeBox can't validate functions
});

export const PLUGIN_PHASES = ["client", "rsc", "runtime", "server"] as const;

/**
 * Where Furin applies a plugin: `runtime` (`Bun.plugin()` for server route
 * imports in development and route discovery), `client` (browser bundle),
 * `server` (server bundle) and `rsc` (React Server Components graph).
 */
export type PluginPhase = (typeof PLUGIN_PHASES)[number];

export type FurinPlugin = BunPlugin & {
  /** Every phase but `runtime`. Ignored when `phases` is set. */
  buildOnly?: boolean;
  /** The only phases this plugin runs in. Default: all phases (see `buildOnly`). */
  phases?: readonly PluginPhase[];
};

/** A built-in target name or a deployment adapter object. */
export type FurinTarget = BuildTarget | FurinAdapter;

// biome-ignore lint/suspicious/noEmptyInterface: Optional packages augment configuration without core dependencies.
export interface FurinConfigExtensions {}

export type FurinConfig = Static<typeof configSchema> &
  FurinConfigExtensions & {
    plugins?: FurinPlugin[];
    static?: StaticExportConfig;
    /**
     * Targets `furin build` builds when `--target` is omitted (default: bun).
     * `--target <name>` picks the entry of that name, else the built-in one —
     * so `vercel({ regions })` here configures `furin build --target vercel`.
     */
    targets?: FurinTarget[];
  };

export function defineConfig(config: FurinConfig): FurinConfig {
  return config;
}
