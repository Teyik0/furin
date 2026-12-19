import type { BunCompileMode, BunCompileOptions } from "../adapter/bun.ts";
import type { AdapterTargetManifest } from "../adapter/types.ts";
import type { FurinPlugin, FurinTarget, StaticExportConfig } from "../config";
import type { RouteI18n, RouteStyle } from "../plugin/route-manifest.ts";
import type { RouteRegistrySnapshot } from "../plugin/route-registry.ts";
import type { ResolvedRoute } from "../server/router/types.ts";
import type { ClientBoundary } from "../rsc/build/discover.ts";

export interface BuildClientOptions {
  /** Route registry evaluated in the discovery process. */
  routeRegistry?: RouteRegistrySnapshot;
  /**
   * Sub-path prefix for the deployment (e.g. "/furin" for GitHub Pages).
   * Passed through to the generated hydrate entry so SPA navigation uses
   * correct physical URLs. Pass "" for root deployments.
   */
  basePath: string;
  /**
   * On-disk client dir name under outDir (default "client"). Multi-instance
   * builds pass "client-<slug>" per mounted app.
   */
  clientDirName?: string;
  /** Inject the evlog client logger into the hydrate entry. Off by default. */
  clientLogging: boolean;
  /** `furin({ i18n })`: page URLs start with their locale. */
  i18n?: boolean;
  /** Client boundaries found in the unstripped server graph. */
  clientBoundaries?: readonly ClientBoundary[];
  /** Write Bun's complete build metafile to this path when provided. */
  metafilePath?: string;
  /** Package barrels Bun should parse on demand instead of loading in full. */
  optimizeImports?: string[];
  outDir: string;
  /** The app whose route registry the client bundle embeds. */
  pages?: { pagesDir: string; style: RouteStyle };
  plugins?: FurinPlugin[];
  /** Record route chunks in the preload manifest. Defaults to true. */
  preloadRouteChunks?: boolean;
  /** Enable Bun's native Rust React Compiler. Defaults to true. */
  reactCompiler?: boolean;
  /**
   * Public path prefix for all emitted JS/CSS chunks.
   * Pass "/_client/" for root deployments; override for basePath deployments,
   * e.g. "/furin/_client/".
   */
  publicPath: string;
  rootLayout: string;
}

export interface BuildRouteManifestEntry {
  hasLayout: boolean;
  hasStaticParams: boolean;
  mode: ResolvedRoute["mode"];
  pagePath: string;
  pattern: string;
  revalidate: number | null;
}

export interface TargetBuildManifest {
  /** Importable, inert Bun application; absent for listening server outputs. */
  appPath?: string;
  buildId: string;
  clientDir: string | null;
  generatedAt: string;
  serverPath: string | null;
  targetDir: string;
  templatePath: string | null;
}

/** Build manifest entry produced by the `package` adapter. */
export interface PackageTargetBuildManifest {
  buildId: string;
  generatedAt: string;
  prefix: string;
  targetDir: string;
}

type AnyTargetManifest =
  | AdapterTargetManifest
  | TargetBuildManifest
  | StaticTargetBuildManifest
  | PackageTargetBuildManifest
  | VercelTargetBuildManifest;

/** One mounted app in a multi-instance build. */
interface BuildAppSpec {
  /** The app's `furin({ i18n })` locales and tags, when the server entry is not evaluated. */
  i18n?: RouteI18n;
  pagesDir: string;
  /** Mount prefix (`""` or absent = root). */
  prefix?: string;
  /** The app calls `furin({ site })`, when the server entry is not evaluated. */
  site?: true;
  style: RouteStyle;
}

export interface BuildManifest {
  /** Every mounted app built into this artifact (multi-instance). */
  apps?: Array<{
    pagesDir: string;
    prefix: string;
    routes: BuildRouteManifestEntry[];
    style: RouteStyle;
  }>;
  generatedAt: string;
  pagesDir: string;
  rootDir: string;
  rootPath: string;
  routes: BuildRouteManifestEntry[];
  serverEntry: string | null;
  /** Keyed by target name. */
  targets: { [target: string]: AnyTargetManifest };
  version: 1;
}

export interface BuildAppOptions {
  /** Emit Bun metafiles for client and supported server bundle analysis. */
  analyze?: boolean;
  /** Bun emits a listening server unless output is explicitly "app". */
  bun?: { output?: "app" | "server" };
  /**
   * Explicit multi-app build (furin.config.ts `apps`). Overrides the mounts
   * found by evaluating the server entry.
   */
  apps?: BuildAppSpec[];
  /** Inject the evlog client logger into the hydrate entry. Defaults to false. */
  clientLogging?: boolean;
  /** Compile the Bun server to an executable; a mode alone keeps the JIT and bytecode. */
  compile?: BunCompileMode | BunCompileOptions;
  /** Package barrels Bun should parse on demand in production client bundles. */
  optimizeImports?: string[];
  plugins?: FurinPlugin[];
  /** Module preloading (furin.config.ts `preload`). */
  preload?: { routeChunks?: boolean };
  /** Enable Bun's native Rust React Compiler for client bundles. Defaults to true. */
  reactCompiler?: boolean;
  rootDir?: string;
  serverEntry?: string;
  /** Runtime packages excluded from server and RSC bundles, including their subpaths. */
  serverExternalPackages?: string[];
  /** Emit server source maps outside deployable output directories. */
  serverSourceMaps?: boolean;
  /** Configuration for the `static` build target. */
  staticConfig?: StaticExportConfig;
  /** One target, several, or `"all"` deploy targets (bun, vercel, static). */
  target: FurinTarget | FurinTarget[] | "all";
}

/** Build manifest entry produced by the `static` adapter. */
export interface StaticTargetBuildManifest {
  basePath: string;
  generatedAt: string;
  outDir: string;
  renderedRoutes: string[];
  skippedRoutes: string[];
}

/** Build manifest entry produced by the Vercel Build Output API adapter. */
export interface VercelTargetBuildManifest {
  buildId: string;
  generatedAt: string;
  isrRoutes: string[];
  outputDir: string;
  serverPath: string;
  ssgRoutes: string[];
}

export interface BuildAppResult {
  manifest: BuildManifest;
  targets: BuildManifest["targets"];
}

export type BunBuildAliasConfig = Bun.BuildConfig & {
  alias?: Record<string, string>;
  outfile?: string;
  packages?: "bundle" | "external";
  write?: boolean;
};
