import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, posix, relative, resolve } from "node:path";
import {
  type ManifestRoute,
  type RouteStyle,
  scanRouteManifest,
} from "../plugin/route-manifest.ts";
import { toPosixPath } from "../shared/utils/index.ts";

export interface MigrateOptions {
  cwd: string;
  dryRun: boolean;
  force: boolean;
  pagesDir: string;
  style: RouteStyle;
}

export interface MigrationRename {
  from: string;
  to: string;
}

/** A rewritten string literal: a `defineRoute` id or a relative import specifier. */
export interface MigrationEdit {
  file: string;
  from: string;
  to: string;
}

/** Something `furin migrate` left untouched, why, and what to do by hand. */
export interface ManualStep {
  file: string;
  reason: string;
  step: string;
}

export interface MigrationReport {
  ids: MigrationEdit[];
  imports: MigrationEdit[];
  manual: ManualStep[];
  renames: MigrationRename[];
}

/**
 * Kind of a file in the Furin 0.8 convention: `root.tsx`, `_route.tsx`
 * layouts, pages, `error.tsx`/`not-found.tsx` boundaries, `_`-prefixed
 * private modules, and anything else (assets, files in `_` folders).
 */
type LegacyKind = "boundary" | "layout" | "other" | "page" | "private" | "root";

interface LegacyFile {
  kind: LegacyKind;
  /** Posix path under the pages directory. */
  path: string;
}

interface Literal {
  end: number;
  start: number;
  /** `undefined` when the id is not a plain string literal. */
  value: string | undefined;
}

interface Edit {
  end: number;
  start: number;
  text: string;
}

const SCRIPT = /\.(?:jsx?|tsx?)$/;
const SCRIPT_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"];
const DEFINE_ROUTE = /\bdefineRoute\s*\(\s*/g;
const STRING_LITERAL = /^(["'`])([^"'`\\\n]*)\1/;
const RELATIVE_IMPORT =
  /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(["'])(\.\.?\/[^"'\n]*)\2/g;
const INDEX_SUFFIX = /\/index$/;
const TRAILING_SLASH = /\/$/;
const MOVING = ".furin-migrate";
const BOUNDARY_METHODS = new Map([
  ["error", ".error()"],
  ["not-found", ".notFound()"],
]);

function isScript(path: string): boolean {
  return SCRIPT.test(path) && !path.endsWith(".d.ts");
}

function legacyKind(path: string, inPrivateFolder: boolean): LegacyKind {
  const name = posix.basename(path);
  if (inPrivateFolder || !isScript(name)) {
    return "other";
  }
  const base = name.slice(0, -extname(name).length);
  if (base === "root") {
    return path === name ? "root" : "other";
  }
  if (BOUNDARY_METHODS.has(base)) {
    return "boundary";
  }
  if (base === "_route") {
    return "layout";
  }
  return base.startsWith("_") ? "private" : "page";
}

function scanLegacy(pagesDir: string): { files: LegacyFile[]; privateFolders: string[] } {
  const files: LegacyFile[] = [];
  const privateFolders: string[] = [];
  for (const entry of readdirSync(pagesDir, { recursive: true, withFileTypes: true })) {
    const path = toPosixPath(relative(pagesDir, join(entry.parentPath, entry.name)));
    const segments = path.split("/");
    const privateIndex = segments.findIndex((segment) => segment.startsWith("_"));
    if (entry.isDirectory()) {
      if (privateIndex === segments.length - 1) {
        privateFolders.push(path);
      }
    } else {
      const inPrivateFolder = privateIndex !== -1 && privateIndex < segments.length - 1;
      files.push({ kind: legacyKind(path, inPrivateFolder), path });
    }
  }
  return {
    files: files.toSorted((left, right) => left.path.localeCompare(right.path)),
    privateFolders,
  };
}

/** `[id]` → `$id` and `[...slug]` → `$`; other folder names read the same in TanStack. */
function tanstackSegment(name: string): string {
  if (name.startsWith("[...")) {
    return "$";
  }
  return name.startsWith("[") ? `$${name.slice(1, -1)}` : name;
}

/** Where a 0.8 file lives in `style`; `undefined` for a top-level `_route.tsx`. */
function targetPath(
  file: LegacyFile,
  style: RouteStyle,
  routeFolders: Set<string>
): string | undefined {
  const folder = posix.dirname(file.path);
  const folders = folder === "." ? [] : folder.split("/");
  const name = posix.basename(file.path);
  const extension = extname(name);
  const base = name.slice(0, -extension.length);
  const at = (...rest: string[]): string =>
    [...(style === "tanstack" ? folders.map(tanstackSegment) : folders), ...rest].join("/");
  switch (file.kind) {
    case "root":
      return style === "nextjs" ? `layout${extension}` : `__root${extension}`;
    case "layout":
      if (folders.length === 0) {
        return;
      }
      return at(`${style === "nextjs" ? "layout" : "route"}${extension}`);
    case "page":
      if (style === "nextjs") {
        return base === "index" ? at(`page${extension}`) : at(base, `page${extension}`);
      }
      // Beside a folder of routes, TanStack reads `x.tsx` as their layout: the page is the folder's index.
      return base !== "index" && routeFolders.has(posix.join(folder, base))
        ? at(tanstackSegment(base), `index${extension}`)
        : at(`${tanstackSegment(base)}${extension}`);
    default:
      return at(name);
  }
}

/** The 0.8 id without the app prefix: the path with `/index` dropped (`""` for the top index). */
function legacyIdPath(path: string): string {
  return `/${path.replace(SCRIPT, "")}`.replace(INDEX_SUFFIX, "");
}

/** The URL pattern 0.8 served a file at, to check the target style serves the same one. */
function legacyPattern(path: string): string {
  const segments = path.replace(SCRIPT, "").split("/");
  const last = segments.at(-1);
  if (last === "index" || last === "_route") {
    segments.pop();
  }
  const pattern = segments.flatMap((segment) => {
    if (segment.startsWith("(") && segment.endsWith(")")) {
      return [];
    }
    if (segment.startsWith("[...")) {
      return ["*"];
    }
    return [segment.startsWith("[") ? `:${segment.slice(1, -1)}` : segment];
  });
  return `/${pattern.join("/")}`;
}

/** The id passed to the file's single `defineRoute(...)` call; `undefined` without a call. */
function routeIdLiteral(source: string): Literal | undefined {
  const calls = [...source.matchAll(DEFINE_ROUTE)];
  const [call] = calls;
  if (call === undefined) {
    return;
  }
  const start = call.index + call[0].length;
  const match = calls.length === 1 ? source.slice(start).match(STRING_LITERAL) : null;
  const value = match?.[2];
  if (!match || value === undefined || (match[1] === "`" && value.includes("${"))) {
    return { end: start, start, value: undefined };
  }
  return { end: start + match[0].length, start, value };
}

/** The app prefix most ids agree on: `"/admin"` when `users.tsx` declares `"/admin/users"`. */
function inferPrefix(entries: { idPath: string; literal: string }[]): string {
  const counts = new Map<string, number>();
  for (const { idPath, literal } of entries) {
    let prefix: string | undefined;
    if (idPath === "") {
      prefix = literal === "/" ? "" : literal;
    } else if (literal.endsWith(idPath)) {
      prefix = literal.slice(0, -idPath.length);
    }
    if (prefix === "" || (prefix?.startsWith("/") && !prefix.endsWith("/"))) {
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
  }
  return [...counts].toSorted((left, right) => right[1] - left[1])[0]?.[0] ?? "";
}

/**
 * Scans empty files laid out at `paths` with the route scanner itself, so the
 * ids `furin migrate` writes are exactly the ones the scanner and typegen
 * expect. Keyed by path under the pages directory.
 */
function scanShadowTree(
  paths: string[],
  style: RouteStyle,
  prefix: string
): Map<string, ManifestRoute> {
  const directory = toPosixPath(mkdtempSync(join(tmpdir(), "furin-migrate-")));
  try {
    for (const path of paths) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), "");
    }
    const { routes } = scanRouteManifest({ pagesDir: directory, prefix, style });
    return new Map(routes.map((route) => [route.sourcePath.slice(directory.length + 1), route]));
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

/** The file a relative specifier loads, and the part of its path the specifier left out. */
function resolveImport(
  pagesDir: string,
  base: string
): { path: string; suffix: string } | undefined {
  const candidates = [
    "",
    ...SCRIPT_EXTENSIONS,
    ...SCRIPT_EXTENSIONS.map((extension) => `/index${extension}`),
  ];
  const suffix = candidates.find((candidate) => {
    const path = join(pagesDir, `${base}${candidate}`);
    return existsSync(path) && statSync(path).isFile();
  });
  return suffix === undefined ? undefined : { path: `${base}${suffix}`, suffix };
}

function importEdits(
  pagesDir: string,
  path: string,
  source: string,
  moves: Map<string, string>
): Edit[] {
  const target = moves.get(path) ?? path;
  const edits: Edit[] = [];
  for (const match of source.matchAll(RELATIVE_IMPORT)) {
    const [, keyword = "", , specifier = ""] = match;
    const resolved = resolveImport(pagesDir, posix.join(posix.dirname(path), specifier));
    if (resolved === undefined || !(moves.has(path) || moves.has(resolved.path))) {
      continue;
    }
    const moved = moves.get(resolved.path) ?? resolved.path;
    const base = moved.endsWith(resolved.suffix)
      ? moved.slice(0, moved.length - resolved.suffix.length)
      : moved.replace(SCRIPT, "");
    const relativeBase = posix.relative(posix.dirname(target), base);
    const text = relativeBase.startsWith("../") ? relativeBase : `./${relativeBase}`;
    if (text !== specifier) {
      const start = match.index + keyword.length + 1;
      edits.push({ end: start + specifier.length, start, text });
    }
  }
  return edits;
}

function occurrences(source: string, text: string): number[] {
  const indexes: number[] = [];
  for (let index = source.indexOf(text); index !== -1; index = source.indexOf(text, index + 1)) {
    indexes.push(index);
  }
  return indexes;
}

/** Script files of the project, outside dependencies, build output and dot folders. */
function projectScripts(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") {
      return [];
    }
    if (entry.isDirectory()) {
      return projectScripts(path);
    }
    return isScript(entry.name) ? [path] : [];
  });
}

/**
 * Whether `pagesDir` still uses the 0.8 convention: it has `root.tsx` or a
 * `_route.tsx` layout, or a route declares its 0.8 id where `style` expects
 * another one. A migrated tree declares the ids of `style`, so running again
 * finds nothing to do.
 */
function isLegacyTree(
  files: LegacyFile[],
  literals: Map<string, Literal | undefined>,
  legacyId: (path: string) => string,
  style: RouteStyle,
  prefix: string
): boolean {
  if (files.some((file) => file.kind === "root" || file.kind === "layout")) {
    return true;
  }
  const declared = [...literals].flatMap(([path, literal]) =>
    literal?.value === undefined ? [] : [{ id: literal.value, path }]
  );
  let current = new Map<string, ManifestRoute>();
  try {
    current = scanShadowTree(
      declared.map(({ path }) => path),
      style,
      prefix
    );
  } catch {
    // Not a valid tree in `style`: the ids below decide.
  }
  return declared.some(
    ({ id, path }) =>
      files.find((file) => file.path === path)?.kind === "page" &&
      id === legacyId(path) &&
      id !== current.get(path)?.id
  );
}

interface Plan {
  edits: Map<string, Edit[]>;
  moves: Map<string, string>;
  report: MigrationReport;
}

/** What every planning step reads: the 0.8 files of the pages directory and their ids. */
interface Context {
  cwd: string;
  display: (path: string) => string;
  files: LegacyFile[];
  legacyId: (path: string) => string;
  literals: Map<string, Literal | undefined>;
  manual: (file: string, reason: string, step: string) => void;
  pagesDir: string;
  prefix: string;
  privateFolders: string[];
  report: MigrationReport;
  rootTarget: string;
  routeFiles: LegacyFile[];
  sources: Map<string, string>;
  style: RouteStyle;
  targets: Map<string, string | undefined>;
}

function readContext(
  cwd: string,
  pagesDir: string,
  style: RouteStyle,
  display: (path: string) => string
): Context {
  const { files, privateFolders } = scanLegacy(pagesDir);
  const sources = new Map(
    files
      .filter((file) => isScript(file.path))
      .map((file) => [file.path, readFileSync(join(pagesDir, file.path), "utf8")])
  );
  const literals = new Map(
    [...sources].map(([path, source]) => [path, routeIdLiteral(source)] as const)
  );
  const routeFiles = files.filter((file) => file.kind === "layout" || file.kind === "page");
  const prefix = inferPrefix(
    routeFiles.flatMap((file) => {
      const literal = literals.get(file.path)?.value;
      return literal === undefined ? [] : [{ idPath: legacyIdPath(file.path), literal }];
    })
  );
  const routeFolders = new Set(
    routeFiles.flatMap((file) => {
      const folders = posix.dirname(file.path).split("/");
      return folders.map((_, index) => folders.slice(0, index + 1).join("/"));
    })
  );
  const targets = new Map(
    files.map((file) => [file.path, targetPath(file, style, routeFolders)] as const)
  );
  const report: MigrationReport = { ids: [], imports: [], manual: [], renames: [] };
  return {
    cwd,
    display,
    files,
    legacyId: (path) => `${prefix}${legacyIdPath(path)}` || "/",
    literals,
    manual: (file, reason, step) => {
      report.manual.push({ file, reason, step });
    },
    pagesDir,
    prefix,
    privateFolders,
    report,
    rootTarget:
      targets.get(files.find((file) => file.kind === "root")?.path ?? "") ??
      (style === "nextjs" ? "layout.tsx" : "__root.tsx"),
    routeFiles,
    sources,
    style,
    targets,
  };
}

/** Never guess: a file the target style would serve elsewhere, or as another kind, stays. */
function keepServedRoutes(
  context: Context,
  moving: Set<string>,
  shadow: Map<string, ManifestRoute>
): void {
  for (const file of context.routeFiles) {
    const route = shadow.get(context.targets.get(file.path) ?? "");
    const pattern = legacyPattern(file.path);
    if (moving.has(file.path) && (route?.kind !== file.kind || route.pattern !== pattern)) {
      moving.delete(file.path);
      context.manual(
        context.display(file.path),
        `${context.style} would ${route ? `serve it as a ${route.kind} at ${route.pattern}` : "not serve it as a route"} (Furin 0.8 served a ${file.kind} at ${pattern})`,
        "rename it by hand"
      );
    }
  }
}

/**
 * The route files to convert: those that declare their 0.8 id. The others are
 * reported with the id to write, computed by scanning the converted tree.
 */
function selectRoutes(context: Context): {
  moving: Set<string>;
  shadow: Map<string, ManifestRoute>;
} {
  const { display, legacyId, literals, manual, routeFiles, targets } = context;
  const moving = new Set<string>();
  const unconverted: { path: string; reason: string }[] = [];
  for (const file of routeFiles) {
    const literal = literals.get(file.path)?.value;
    if (targets.get(file.path) === undefined) {
      manual(
        display(file.path),
        "a top-level _route.tsx wraps every page, which is the root layout's job",
        `move its layout into ${display(context.rootTarget)}, then delete it`
      );
    } else if (literal === undefined) {
      unconverted.push({ path: file.path, reason: "its defineRoute id is not a string literal" });
    } else if (literal === legacyId(file.path)) {
      moving.add(file.path);
    } else {
      unconverted.push({
        path: file.path,
        reason: `its id ${JSON.stringify(literal)} is not its Furin 0.8 id ${JSON.stringify(legacyId(file.path))}`,
      });
    }
  }
  const shadow = scanShadowTree(
    routeFiles.flatMap((file) => targets.get(file.path) ?? []),
    context.style,
    context.prefix
  );
  for (const { path, reason } of unconverted) {
    const target = targets.get(path) ?? path;
    const write = `write defineRoute(${JSON.stringify(shadow.get(target)?.id)})`;
    manual(
      display(path),
      reason,
      target === path ? write : `move it to ${display(target)} and ${write}`
    );
  }
  keepServedRoutes(context, moving, shadow);
  return { moving, shadow };
}

/** Converted route files, and the files of renamed folders, minus those whose path is taken. */
function planMoves(context: Context, moving: Set<string>): Map<string, string> {
  const { display, files, targets } = context;
  const moves = new Map<string, string>();
  for (const file of files) {
    const target = targets.get(file.path);
    const isRoute = file.kind === "layout" || file.kind === "page";
    if (target !== undefined && target !== file.path && (!isRoute || moving.has(file.path))) {
      moves.set(file.path, target);
    }
  }
  // A path held by a file that stays, or claimed by another move, keeps the file where it is.
  for (let settled = false; !settled; ) {
    settled = true;
    const claimed = new Set<string>();
    for (const [from, to] of moves) {
      if (claimed.has(to) || (existsSync(join(context.pagesDir, to)) && !moves.has(to))) {
        moves.delete(from);
        moving.delete(from);
        settled = false;
        context.manual(
          display(from),
          `its ${context.style} path ${display(to)} is taken`,
          `move or rename ${display(to)}, then run furin migrate again`
        );
        break;
      }
      claimed.add(to);
    }
  }
  return moves;
}

/** Id and relative import rewrites, keyed by the path each file ends up at. */
function planEdits(
  context: Context,
  moves: Map<string, string>,
  moving: Set<string>,
  shadow: Map<string, ManifestRoute>
): Map<string, Edit[]> {
  const { display, report } = context;
  const edits = new Map<string, Edit[]>();
  for (const [path, source] of context.sources) {
    const target = moves.get(path) ?? path;
    const fileEdits = importEdits(context.pagesDir, path, source, moves);
    for (const edit of fileEdits) {
      const from = source.slice(edit.start, edit.end);
      report.imports.push({ file: display(target), from, to: edit.text });
    }
    const literal = context.literals.get(path);
    const id = shadow.get(target)?.id;
    if (
      moving.has(path) &&
      literal?.value !== undefined &&
      id !== undefined &&
      id !== literal.value
    ) {
      const quote = source[literal.start];
      fileEdits.push({ end: literal.end, start: literal.start, text: `${quote}${id}${quote}` });
      report.ids.push({ file: display(target), from: literal.value, to: id });
    }
    if (fileEdits.length > 0) {
      edits.set(target, fileEdits);
    }
  }
  return edits;
}

function boundaryRoute(context: Context, path: string): string {
  const { display, targets } = context;
  if (posix.dirname(path) === ".") {
    return display(context.rootTarget);
  }
  const layout = context.routeFiles.find(
    (file) => file.kind === "layout" && posix.dirname(file.path) === posix.dirname(path)
  );
  const layoutTarget = layout === undefined ? undefined : targets.get(layout.path);
  return layoutTarget === undefined
    ? `the pages under ${display(posix.dirname(targets.get(path) ?? path))}`
    : `${display(layoutTarget)} (or on each page under it, to keep the layout on screen)`;
}

/** Manual steps for code the move cannot fix: catch-all params, boundaries, `_` modules. */
function reportCodeChanges(
  context: Context,
  moves: Map<string, string>,
  moving: Set<string>
): void {
  const { display, literals, manual } = context;
  const finalPath = (path: string): string => display(moves.get(path) ?? path);
  for (const path of moving) {
    if (path.includes("[...")) {
      manual(
        finalPath(path),
        'a catch-all param is read as params._splat instead of params["*"]',
        "rename it in the params schema, loader, staticParams() and <Link params>"
      );
    }
  }
  for (const file of context.files) {
    const method = BOUNDARY_METHODS.get(posix.basename(file.path).replace(SCRIPT, ""));
    if (file.kind === "boundary" && method !== undefined && literals.get(file.path) === undefined) {
      manual(
        finalPath(file.path),
        "boundary files are route methods now",
        `declare ${method} with this file's component on ${boundaryRoute(context, file.path)}, then delete it`
      );
    }
  }
  if (context.style !== "tanstack") {
    return;
  }
  for (const file of context.files) {
    if (file.kind === "private" && literals.get(file.path) === undefined) {
      manual(
        finalPath(file.path),
        "TanStack reads a _-prefixed file as a pathless layout",
        `rename it with a - prefix (-${posix.basename(file.path).slice(1)}) and update its imports, or move it out of the pages directory`
      );
    }
  }
  for (const folder of context.privateFolders) {
    if (![...literals].some(([path, literal]) => literal && path.startsWith(`${folder}/`))) {
      manual(
        display(folder.split("/").map(tanstackSegment).join("/")),
        "TanStack reads a _-prefixed folder as a pathless route segment",
        `rename it with a - prefix (-${posix.basename(folder).slice(1)}) and update its imports, or move it out of the pages directory`
      );
    }
  }
}

/**
 * Lists project files that spell a rewritten id elsewhere than its
 * `defineRoute` call. Ids that are also a page URL (`"/blog"` for
 * `blog/index.tsx`) are skipped: links take URLs, which do not change.
 */
function reportOldIds(context: Context): void {
  const { cwd, literals, prefix } = context;
  const pageUrls = new Set(
    context.routeFiles
      .filter((file) => file.kind === "page")
      .map((file) => `${prefix}${legacyPattern(file.path)}`.replace(TRAILING_SLASH, "") || "/")
  );
  const renamed = context.report.ids.filter(({ from }) => !pageUrls.has(from));
  for (const path of renamed.length > 0 ? projectScripts(cwd) : []) {
    const source = readFileSync(path, "utf8");
    const ownId = literals.get(toPosixPath(relative(context.pagesDir, path)))?.start;
    for (const { from, to } of renamed) {
      const named = ['"', "'", "`"].some((quote) =>
        occurrences(source, `${quote}${from}${quote}`).some((index) => index !== ownId)
      );
      if (named) {
        context.manual(
          toPosixPath(relative(cwd, path)),
          `it names the Furin 0.8 id ${JSON.stringify(from)}`,
          `use ${JSON.stringify(to)}`
        );
      }
    }
  }
}

function planMigration(
  cwd: string,
  pagesDir: string,
  style: RouteStyle,
  display: (path: string) => string
): Plan {
  const context = readContext(cwd, pagesDir, style, display);
  const legacy = isLegacyTree(
    context.files,
    context.literals,
    context.legacyId,
    style,
    context.prefix
  );
  const { moving, shadow } = legacy
    ? selectRoutes(context)
    : { moving: new Set<string>(), shadow: new Map<string, ManifestRoute>() };
  const moves = planMoves(context, moving);
  const edits = planEdits(context, moves, moving, shadow);
  reportCodeChanges(context, moves, moving);
  reportOldIds(context);
  const { report } = context;
  report.renames = [...moves].map(([from, to]) => ({ from: display(from), to: display(to) }));
  return { edits, moves, report };
}

function git(directory: string, args: string[]): { error: string; ok: boolean; output: string } {
  // The pages directory picks the repository, not a GIT_DIR inherited from a git hook.
  const { GIT_DIR: _dir, GIT_INDEX_FILE: _index, GIT_WORK_TREE: _workTree, ...env } = process.env;
  const result = Bun.spawnSync(["git", ...args], { cwd: directory, env, stderr: "pipe" });
  return {
    error: result.stderr.toString().trim(),
    ok: result.exitCode === 0,
    output: result.stdout.toString(),
  };
}

function moveFile(pagesDir: string, from: string, to: string): void {
  mkdirSync(dirname(join(pagesDir, to)), { recursive: true });
  renameSync(join(pagesDir, from), join(pagesDir, to));
}

function removeEmptyFolders(pagesDir: string, paths: Iterable<string>): void {
  for (const path of paths) {
    for (let folder = posix.dirname(path); folder !== "."; folder = posix.dirname(folder)) {
      const directory = join(pagesDir, folder);
      if (!existsSync(directory) || readdirSync(directory).length > 0) {
        break;
      }
      rmdirSync(directory);
    }
  }
}

/**
 * Converts a pages directory from the Furin 0.8 convention (`root.tsx`,
 * `_route.tsx`, `[id].tsx`, ids such as `"/personnes/[id]"`) to `style`.
 */
export function migrate(options: MigrateOptions): MigrationReport {
  const pagesDir = resolve(options.cwd, options.pagesDir);
  if (!existsSync(pagesDir)) {
    throw new Error(
      `[furin] ${options.pagesDir} not found: pass the Furin 0.8 pages directory with --pagesDir.`
    );
  }
  const display = (path: string): string =>
    posix.join(toPosixPath(relative(options.cwd, pagesDir)), path);
  const inGit =
    Bun.which("git") !== null && git(pagesDir, ["rev-parse", "--is-inside-work-tree"]).ok;
  if (
    !(options.dryRun || options.force) &&
    inGit &&
    git(pagesDir, ["status", "--porcelain"]).output
  ) {
    throw new Error(
      `[furin] The git work tree of ${options.pagesDir} has uncommitted changes: commit or stash them so you can review and revert the migration, or pass --force.`
    );
  }
  const { edits, moves, report } = planMigration(options.cwd, pagesDir, options.style, display);
  if (options.dryRun) {
    return report;
  }
  // Two passes, so a file may take the place of another one that moves away.
  for (const from of moves.keys()) {
    moveFile(pagesDir, from, `${from}${MOVING}`);
  }
  for (const [from, to] of moves) {
    moveFile(pagesDir, `${from}${MOVING}`, to);
  }
  let staging: { error: string; ok: boolean } = { error: "", ok: true };
  if (inGit && moves.size > 0) {
    // What `git mv` does for each tracked file, in one call: stage the removal and the new path.
    const tracked = new Set(git(pagesDir, ["ls-files", "-z"]).output.split("\0"));
    const staged = [...moves].filter(([from]) => tracked.has(from)).flat();
    staging = git(pagesDir, ["--literal-pathspecs", "add", "--", ...staged]);
  }
  for (const [path, fileEdits] of edits) {
    let source = readFileSync(join(pagesDir, path), "utf8");
    for (const edit of fileEdits.toSorted((left, right) => right.start - left.start)) {
      source = `${source.slice(0, edit.start)}${edit.text}${source.slice(edit.end)}`;
    }
    writeFileSync(join(pagesDir, path), source);
  }
  removeEmptyFolders(pagesDir, moves.keys());
  if (!staging.ok) {
    // The files are moved and rewritten: only the staging of the renames is missing.
    throw new Error(
      `[furin] ${options.pagesDir} is migrated, but git add failed, so the renames are not staged: ${staging.error}`
    );
  }
  return report;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The plan or the result, as `furin migrate` prints it. */
export function formatMigrationReport(report: MigrationReport, dryRun: boolean): string {
  const lines: string[] = [];
  const section = (title: string, entries: string[]): void => {
    if (entries.length > 0) {
      lines.push(title, ...entries.map((entry) => `  ${entry}`), "");
    }
  };
  const verb = (past: string, planned: string): string => (dryRun ? planned : past);
  section(
    `${verb("Renamed", "Would rename")} ${plural(report.renames.length, "file")}`,
    report.renames.map(({ from, to }) => `${from} → ${to}`)
  );
  section(
    `${verb("Rewrote", "Would rewrite")} ${plural(report.ids.length, "route id")}`,
    report.ids.map(({ file, from, to }) => `${file}: "${from}" → "${to}"`)
  );
  section(
    `${verb("Rewrote", "Would rewrite")} ${plural(report.imports.length, "import")}`,
    report.imports.map(({ file, from, to }) => `${file}: "${from}" → "${to}"`)
  );
  if (report.renames.length + report.ids.length + report.imports.length === 0) {
    lines.push("Nothing to migrate: no Furin 0.8 route left in this pages directory.", "");
  }
  section(
    `${plural(report.manual.length, "manual step")} (left untouched)`,
    report.manual.map(({ file, reason, step }) => `${file}\n      ${reason}\n      → ${step}`)
  );
  if (dryRun) {
    lines.push("Dry run: nothing was changed.");
  } else if (report.renames.length + report.ids.length + report.imports.length > 0) {
    lines.push("Review the result with git diff; git reset --hard and git clean -fd undo it.");
  }
  return lines.join("\n").trimEnd();
}
