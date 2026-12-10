import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readdirSync } from "node:fs";
import { extname } from "node:path";
import { expandOptionalSegments } from "../shared/route-specificity.ts";
import { toPosixPath } from "../shared/utils/index.ts";

/**
 * File-routing convention of one `furin()` app. Both styles produce the same
 * manifest, keyed by TanStack Start ids, so switching style only renames files.
 */
export type RouteStyle = "nextjs" | "tanstack";

/** Each style's conventional pages directory: Next.js `app/`, TanStack Start `routes/`. */
export const DEFAULT_PAGES_DIRS: { [Style in RouteStyle]: string } = {
  nextjs: "src/app",
  tanstack: "src/routes",
};

/** What a build knows of `furin({ i18n })`: the static half of its options. */
export interface RouteI18n {
  /** Every locale the mount can ever serve. */
  readonly locales: readonly string[];
  /** Cache tags every page carries. */
  readonly tags: readonly string[];
}

export interface RouteInstanceSpec {
  /**
   * `furin({ i18n })`: its page patterns start with the locale segment
   * everywhere but the route types.
   */
  i18n?: RouteI18n;
  pagesDir: string;
  prefix: string;
  /** `furin({ site })`: its pages render per site, on demand, never at build time. */
  site?: true;
  style: RouteStyle;
}

export interface RouteParam {
  /** `_splat` for a catch-all segment. */
  name: string;
  optional: boolean;
}

export interface ManifestRoute {
  /** `defineRoute(id)`: the app prefix, then the TanStack id (`/board/$boardId/` for an index). */
  id: string;
  kind: "layout" | "page";
  /** Path params of the route and its layouts, shallow → deep. */
  params: RouteParam[];
  /** Source of the parent layout; `undefined` when the root layout is the parent. */
  parentPath: string | undefined;
  /** URL pattern under the app prefix: `/board/:boardId`, `/docs/*`, `/:lang?/about`. */
  pattern: string;
  sourcePath: string;
}

export interface RouteManifest {
  /** Root layout module (`__root.tsx`, or `layout.tsx` at the top of a Next.js app). */
  rootPath: string;
  /** Layouts and pages in deterministic depth-first order. */
  routes: ManifestRoute[];
}

type Segment =
  | { type: "group"; raw: string }
  | { type: "param"; name: string; optional: boolean; raw: string }
  | { type: "pathless"; raw: string }
  | { type: "splat"; raw: string }
  | { type: "static"; raw: string; value: string };

interface Candidate {
  /** `route.tsx`, `layout.tsx` or a pathless file: a layout whatever its children. */
  forcedLayout: boolean;
  index: boolean;
  segments: Segment[];
  sourcePath: string;
}

interface StyleScan {
  candidates: Candidate[];
  rootPath: string;
}

const ROUTE_EXTENSION = /\.(?:jsx?|tsx?)$/;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BRACKET_ESCAPE = /\[([^\]]*)\]/g;
const SOURCE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"];
const PARAM_SEGMENT = /(^|\/):[^/]+/g;
/** `[...slug]` and the optional `[[...slug]]`. */
const NEXT_CATCH_ALL = /^\[\[?\.\.\.([^\]]+)\]\]?$/;
const NEXT_UNDERSCORE = /%5F/gi;
/** Intercepting route markers: `(.)`, `(..)`, `(..)(..)` and `(...)`. */
const NEXT_INTERCEPTING = /^\(\.{1,3}\)/;

/** Posix paths on every platform: consumers compare and slice them by "/". */
function child(directory: string, name: string): string {
  return `${directory}/${name}`;
}

function sortedEntries(directory: string) {
  return readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name)
  );
}

function moduleBase(name: string): string | undefined {
  if (name.endsWith(".d.ts") || !ROUTE_EXTENSION.test(name)) {
    return;
  }
  return name.slice(0, -extname(name).length);
}

function findModule(directory: string, base: string): string | undefined {
  return SOURCE_EXTENSIONS.map((extension) => child(directory, `${base}${extension}`)).find(
    (path) => existsSync(path)
  );
}

function paramName(name: string, raw: string, sourcePath: string): string {
  if (!PARAM_NAME.test(name)) {
    throw new Error(
      `[furin] Invalid dynamic parameter ${JSON.stringify(raw)} in ${JSON.stringify(sourcePath)}. Parameter names must match ${PARAM_NAME}.`
    );
  }
  return name;
}

// ── TanStack Start ──────────────────────────────────────────────────────────

/** Splits `posts.$postId.edit` on dots outside `[...]` escapes. */
function splitFlatName(base: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let escaped = false;
  for (const character of base) {
    if (character === "[") {
      escaped = true;
    } else if (character === "]") {
      escaped = false;
    }
    if (character === "." && !escaped) {
      tokens.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  tokens.push(current);
  return tokens;
}

function tanstackSegment(raw: string, sourcePath: string): Segment {
  if (raw.startsWith("(") && raw.endsWith(")")) {
    return { raw, type: "group" };
  }
  if (raw === "$") {
    return { raw, type: "splat" };
  }
  // `posts_` and `$postId_` leave their layout: same URL segment, different id.
  const unnested = raw.endsWith("_") ? raw.slice(0, -1) : raw;
  if (unnested.startsWith("{-$") && unnested.endsWith("}")) {
    return {
      name: paramName(unnested.slice(3, -1), raw, sourcePath),
      optional: true,
      raw,
      type: "param",
    };
  }
  if (unnested.replace(BRACKET_ESCAPE, "").includes("{")) {
    throw new Error(
      `[furin] ${sourcePath}: path param prefixes, suffixes and {$name} are not supported. Use $name for a param or {-$name} for an optional one.`
    );
  }
  if (unnested.startsWith("$")) {
    return {
      name: paramName(unnested.slice(1), raw, sourcePath),
      optional: false,
      raw,
      type: "param",
    };
  }
  if (raw.startsWith("_")) {
    return { raw, type: "pathless" };
  }
  return { raw, type: "static", value: unnested.replace(BRACKET_ESCAPE, "$1") };
}

/** A TanStack route file: `index`, `route` and flat `a.$b` names under `segments`. */
function tanstackCandidate(base: string, segments: Segment[], sourcePath: string): Candidate {
  const tokens = splitFlatName(base);
  const last = tokens.at(-1);
  const index = last === "index";
  const routeFile = last === "route";
  if (last === "lazy" && tokens.length > 1) {
    throw new Error(
      `[furin] ${sourcePath}: .lazy route files are not supported. Furin already loads each route file on demand: move its component into ${tokens.slice(0, -1).join(".")}${extname(sourcePath)}.`
    );
  }
  const own = (index || routeFile ? tokens.slice(0, -1) : tokens).map((token) =>
    tanstackSegment(token, sourcePath)
  );
  const routeSegments = [...segments, ...own];
  if (routeFile && routeSegments.length === 0) {
    throw new Error(
      `[furin] ${sourcePath}: a top-level route.tsx has no path to wrap. The root layout lives in __root.tsx.`
    );
  }
  return {
    forcedLayout: routeFile || routeSegments.at(-1)?.type === "pathless",
    index,
    segments: routeSegments,
    sourcePath,
  };
}

function scanTanstack(pagesDir: string): StyleScan {
  const candidates: Candidate[] = [];
  const walk = (directory: string, segments: Segment[]): void => {
    for (const entry of sortedEntries(directory)) {
      if (entry.name.startsWith("-")) {
        continue;
      }
      const sourcePath = child(directory, entry.name);
      if (entry.isDirectory()) {
        walk(sourcePath, [...segments, tanstackSegment(entry.name, sourcePath)]);
        continue;
      }
      const base = moduleBase(entry.name);
      if (base !== undefined && !(segments.length === 0 && base === "__root")) {
        candidates.push(tanstackCandidate(base, segments, sourcePath));
      }
    }
  };
  walk(pagesDir, []);
  return {
    candidates,
    rootPath: findModule(pagesDir, "__root") ?? child(pagesDir, "__root.tsx"),
  };
}

// ── Next.js App Router ──────────────────────────────────────────────────────

function nextSegment(name: string, sourcePath: string): Segment {
  if (name.startsWith("@")) {
    throw new Error(
      `[furin] ${sourcePath}: parallel routes are not supported. Render the slot's view from the layout.tsx or page.tsx of this folder.`
    );
  }
  if (NEXT_INTERCEPTING.test(name)) {
    throw new Error(
      `[furin] ${sourcePath}: intercepting routes are not supported. Open the view as a modal from the page that links to it, for example behind a search param.`
    );
  }
  if (name.startsWith("(") && name.endsWith(")")) {
    return { raw: name, type: "group" };
  }
  const catchAll = name.match(NEXT_CATCH_ALL);
  if (catchAll?.[1] !== undefined) {
    paramName(catchAll[1], name, sourcePath);
    return { raw: "$", type: "splat" };
  }
  if (name.startsWith("[") && name.endsWith("]")) {
    const name_ = paramName(name.slice(1, -1), name, sourcePath);
    return { name: name_, optional: false, raw: `$${name_}`, type: "param" };
  }
  // `%5F` is the App Router's escape for a literal `_`; TanStack ids spell it `[_]`.
  return {
    raw: name.replaceAll(NEXT_UNDERSCORE, "[_]"),
    type: "static",
    value: name.replaceAll(NEXT_UNDERSCORE, "_"),
  };
}

interface NextScanState {
  candidates: Candidate[];
  rootPath: string | undefined;
}

/** App Router boundary files, and the route method each one is declared with in Furin. */
const NEXT_BOUNDARY_METHODS = new Map([
  ["error", ".error()"],
  ["loading", ".pending()"],
  ["not-found", ".notFound()"],
]);

const METADATA_IMAGE =
  "put the image in public/ (or serve it from Elysia) and link it from the page's head().";
const ACCESS_FILE =
  "check access in the route's loader, then redirect or throw and render the failure with .error().";
const metadataRoute = (path: string): string =>
  `serve it from your Elysia app, for example .get(${JSON.stringify(path)}, handler).`;

/** Other App Router files Furin has no convention for, and what to use instead. */
const NEXT_UNSUPPORTED_FILES = new Map([
  ["apple-icon", METADATA_IMAGE],
  ["default", "it only fills parallel-route slots, which Furin does not support: remove it."],
  ["forbidden", ACCESS_FILE],
  ["global-error", "declare .error() on the root layout (the top-level layout.tsx)."],
  ["icon", METADATA_IMAGE],
  ["manifest", metadataRoute("/manifest.webmanifest")],
  ["opengraph-image", METADATA_IMAGE],
  ["robots", metadataRoute("/robots.txt")],
  ["sitemap", metadataRoute("/sitemap.xml")],
  [
    "template",
    "use layout.tsx, and remountDeps in the page's .config() to reset state on navigation.",
  ],
  ["twitter-image", METADATA_IMAGE],
  ["unauthorized", ACCESS_FILE],
]);

/** Records one App Router file: a page, a layout or the root layout. */
function addNextFile(
  state: NextScanState,
  base: string | undefined,
  segments: Segment[],
  sourcePath: string
): void {
  if (base === "route") {
    throw new Error(
      `[furin] ${sourcePath}: route handlers are not supported. Declare API routes on your Elysia app instead.`
    );
  }
  const boundaryMethod = base === undefined ? undefined : NEXT_BOUNDARY_METHODS.get(base);
  if (boundaryMethod !== undefined) {
    throw new Error(
      `[furin] ${sourcePath}: boundary files are not supported. Declare it with ${boundaryMethod} on the route of this folder (layout.tsx or page.tsx).`
    );
  }
  const equivalent = base === undefined ? undefined : NEXT_UNSUPPORTED_FILES.get(base);
  if (equivalent !== undefined) {
    throw new Error(`[furin] ${sourcePath}: ${base} files are not supported: ${equivalent}`);
  }
  if (base === "layout" && segments.at(-1)?.type === "splat") {
    throw new Error(
      `[furin] ${sourcePath}: a layout cannot share a catch-all folder with its page: move it to the parent folder.`
    );
  }
  if (base === "page" || (base === "layout" && segments.length > 0)) {
    state.candidates.push({
      forcedLayout: base === "layout",
      // `docs/[...slug]/page.tsx` is TanStack's `docs/$.tsx`, not an index.
      index: base === "page" && segments.at(-1)?.type !== "splat",
      segments,
      sourcePath,
    });
  } else if (base === "layout") {
    state.rootPath ??= sourcePath;
  }
}

function scanNext(pagesDir: string): StyleScan {
  const state: NextScanState = { candidates: [], rootPath: undefined };
  const walk = (directory: string, segments: Segment[]): void => {
    for (const entry of sortedEntries(directory)) {
      const sourcePath = child(directory, entry.name);
      if (!entry.isDirectory()) {
        addNextFile(state, moduleBase(entry.name), segments, sourcePath);
      } else if (!entry.name.startsWith("_")) {
        // `_folder` opts a folder out of routing, as in the App Router.
        walk(sourcePath, [...segments, nextSegment(entry.name, sourcePath)]);
      }
    }
  };
  walk(pagesDir, []);
  return {
    candidates: state.candidates,
    rootPath: state.rootPath ?? child(pagesDir, "layout.tsx"),
  };
}

// ── Shared tree ─────────────────────────────────────────────────────────────

function segmentKey(segments: Segment[]): string {
  return segments.map((segment) => segment.raw).join("/");
}

function segmentPattern(segment: Segment): string | undefined {
  switch (segment.type) {
    case "group":
    case "pathless":
      return;
    case "param":
      return `:${segment.name}${segment.optional ? "?" : ""}`;
    case "splat":
      return "*";
    default:
      return segment.value;
  }
}

function urlPattern(segments: Segment[]): string {
  return `/${segments.flatMap((segment) => segmentPattern(segment) ?? []).join("/")}`;
}

function routeParams(segments: Segment[]): RouteParam[] {
  return segments.flatMap((segment): RouteParam[] => {
    if (segment.type === "param") {
      return [{ name: segment.name, optional: segment.optional }];
    }
    return segment.type === "splat" ? [{ name: "_splat", optional: false }] : [];
  });
}

function assertSplatLast(candidate: Candidate): void {
  const splat = candidate.segments.findIndex((segment) => segment.type === "splat");
  if (splat !== -1 && splat < candidate.segments.length - 1) {
    throw new Error(
      `[furin] ${candidate.sourcePath}: a catch-all segment must be the last segment of its path.`
    );
  }
}

function assertUniqueParams(candidate: Candidate): void {
  const seen = new Set<string>();
  for (const { name } of routeParams(candidate.segments)) {
    if (seen.has(name)) {
      throw new Error(
        `[furin] ${candidate.sourcePath}: the parameter ${JSON.stringify(name)} appears twice in its path. Rename one of them.`
      );
    }
    seen.add(name);
  }
}

/** Collision keys of a page: one per concrete variant, params renamed `:param`. */
function patternKeys(pattern: string): string[] {
  const keys = expandOptionalSegments(pattern).map((variant) =>
    variant.replace(PARAM_SEGMENT, "$1:param")
  );
  // `/{-$a}/{-$b}/docs` serves `/:param/docs` twice: one page, not a collision.
  return [...new Set(keys)];
}

/** Records a page's collision keys, rejecting one another page already claims. */
function claimPatterns(
  seenPatterns: Map<string, string>,
  pattern: string,
  sourcePath: string,
  relativePath: (path: string) => string
): void {
  for (const patternKey of patternKeys(pattern)) {
    const previous = seenPatterns.get(patternKey);
    if (previous !== undefined) {
      throw new Error(
        `[furin] Duplicate route pattern "${patternKey}" from "${relativePath(previous)}" and "${relativePath(sourcePath)}".`
      );
    }
    seenPatterns.set(patternKey, sourcePath);
  }
}

function buildManifest(scan: StyleScan, pagesDir: string, prefix: string): RouteManifest {
  const relativePath = (path: string): string => path.slice(pagesDir.length + 1);
  const { candidates } = scan;
  const keys = candidates.map((candidate) => segmentKey(candidate.segments));
  const hasDescendant = (key: string, self: Candidate): boolean =>
    candidates.some(
      (other, index) =>
        other !== self &&
        (keys[index]?.startsWith(`${key}/`) === true || (other.index && keys[index] === key))
    );

  const layouts = new Map<string, string>();
  const kinds = candidates.map((candidate, index): ManifestRoute["kind"] => {
    assertSplatLast(candidate);
    assertUniqueParams(candidate);
    const key = keys[index] ?? "";
    const isLayout = !candidate.index && (candidate.forcedLayout || hasDescendant(key, candidate));
    if (!isLayout) {
      return "page";
    }
    const existing = layouts.get(key);
    if (existing !== undefined) {
      throw new Error(
        `[furin] Two layouts wrap "/${key}": "${relativePath(existing)}" and "${relativePath(candidate.sourcePath)}".`
      );
    }
    layouts.set(key, candidate.sourcePath);
    return "layout";
  });

  const seenIds = new Map<string, string>();
  const seenPatterns = new Map<string, string>();
  const routes = candidates.map((candidate, index): ManifestRoute => {
    const kind = kinds[index] ?? "page";
    const { segments, sourcePath } = candidate;
    const key = keys[index] ?? "";
    // An index sits under the layout sharing its path; anything else under a strict ancestor.
    let parentPath = candidate.index ? layouts.get(key) : undefined;
    for (let depth = segments.length - 1; parentPath === undefined && depth > 0; depth -= 1) {
      parentPath = layouts.get(segmentKey(segments.slice(0, depth)));
    }
    const path = `/${key}${candidate.index && key !== "" ? "/" : ""}`;
    const id = prefix === "" ? path : `${prefix}${path}`;
    const previousId = seenIds.get(id);
    if (previousId !== undefined) {
      throw new Error(
        `[furin] Duplicate route id "${id}" from "${relativePath(previousId)}" and "${relativePath(sourcePath)}".`
      );
    }
    seenIds.set(id, sourcePath);
    const pattern = urlPattern(segments);
    if (kind === "page") {
      claimPatterns(seenPatterns, pattern, sourcePath, relativePath);
    }
    return { id, kind, params: routeParams(segments), parentPath, pattern, sourcePath };
  });

  return { rootPath: scan.rootPath, routes };
}

const scanScope = new AsyncLocalStorage<Map<string, RouteManifest>>();

/**
 * Runs `work` with one shared walk per pages directory: every reader inside
 * it gets the manifest of the first scan. For work that leaves the route file
 * set unchanged, such as the readers of one development save.
 */
export function withRouteManifestScan<T>(work: () => Promise<T>): Promise<T> {
  return scanScope.run(new Map(), work);
}

/**
 * The single filesystem walk behind every route consumer (route tree,
 * discovery, typegen, route-config checks, dev topology).
 */
export function scanRouteManifest({ pagesDir, prefix, style }: RouteInstanceSpec): RouteManifest {
  const directory = toPosixPath(pagesDir);
  const scans = scanScope.getStore();
  const key = JSON.stringify([directory, prefix, style]);
  const scanned = scans?.get(key);
  if (scanned) {
    return scanned;
  }
  const manifest = buildManifest(
    style === "nextjs" ? scanNext(directory) : scanTanstack(directory),
    directory,
    prefix
  );
  scans?.set(key, manifest);
  return manifest;
}
