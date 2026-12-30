import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { toPosixPath } from "../../shared/utils/index.ts";
import { currentInstance, type FurinInstance } from "../instance.ts";
import { detectLoaderFromPath, SCRIPT_FILE_FILTER } from "../lang-detect.ts";
import type { RouteRenderer } from "../router/dispatch.ts";
import type { ResolvedRoute, RootLayout } from "../router/types.ts";
import { WeakRegistry } from "../weak-registry.ts";

const DEV_ERROR_PROTOCOL_VERSION = 1;

export type DevErrorPhase = "hydrate" | "import" | "loader" | "render" | "transform";

export interface DevErrorPayload {
  cause: string | null;
  column: number | null;
  file: string | null;
  importChain: string[];
  line: number | null;
  message: string;
  phase: DevErrorPhase;
  route: string;
  stack: string | null;
}

export interface DevelopmentRouteSnapshot {
  render: RouteRenderer;
  root: RootLayout;
  routes: ResolvedRoute[];
}

interface DevEventBase {
  id: number;
  revision: number;
  serverId: string;
  version: typeof DEV_ERROR_PROTOCOL_VERSION;
}

export type DevGraphEvent =
  | (DevEventBase & { error: DevErrorPayload; type: "error" })
  | (DevEventBase & { type: "ready" });

interface DevModuleCacheEntry {
  module: Promise<unknown>;
  sourceVersion: string;
}

interface DevModuleRevision {
  /** The edit count when this module was last versioned. */
  checkedAt: number;
  revision: number;
}

interface DevSource {
  /** The edit count when this source was last seen to change, 0 if it never did. */
  changedAt: number;
  stamp: string;
}

export interface DevGraphMetrics {
  events: number;
  modules: number;
  revision: number;
}

export interface DevSourcePosition {
  column: number | null;
  file: string;
  line: number | null;
}

type DevModuleImporter<Module> = (specifier: string) => Promise<Module>;

const EVENT_LIMIT = 100;

function sourceStamp(path: string): string {
  // statSync throws ENOTDIR, even with `throwIfNoEntry: false`, once a file replaces a directory.
  if (!existsSync(path)) {
    return "missing";
  }
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats ? `${stats.mtimeNs}:${stats.size}` : "missing";
}

function normalizeModulePath(path: string): string {
  return toPosixPath(path);
}

export function resolveDevSourceImports(
  source: string,
  path: string,
  loader: "js" | "jsx" | "ts" | "tsx"
) {
  const imports: string[] = [];
  const transpiler = new Bun.Transpiler({ loader });
  for (const imported of transpiler.scanImports(source)) {
    try {
      const extension = extname(imported.path);
      const isSourceExtension = SCRIPT_FILE_FILTER.test(imported.path);
      const absolute =
        imported.path.startsWith(".") && extension && !isSourceExtension
          ? resolve(dirname(path), imported.path)
          : Bun.resolveSync(imported.path, dirname(path));
      const resolved = normalizeModulePath(absolute);
      if (isAbsolute(resolved) && !resolved.includes("/node_modules/")) {
        imports.push(resolved);
      }
    } catch {
      // Bun's import error remains the primary diagnostic.
    }
  }
  return { imports, transpiler };
}

function transformErrorPosition(
  error: unknown,
  message: string,
  path: string
): DevSourcePosition | undefined {
  if (!(error instanceof Error) || error.message !== message) {
    return;
  }
  const { position } = error as Error & {
    position?: { column?: unknown; line?: unknown };
  };
  return {
    column: typeof position?.column === "number" ? position.column : null,
    file: path,
    line: typeof position?.line === "number" ? position.line : null,
  };
}

/**
 * Single source of truth for development runtime state.
 *
 * A graph commit swaps the complete route snapshot before publishing `ready`,
 * so requests never observe a partially rebuilt route tree. Module identities,
 * per-runtime cache state, compilation revisions, and overlay events share the
 * same lifetime.
 */
export class DevGraph<Snapshot> {
  readonly #dependencies = new Map<string, Set<string>>();
  readonly #events: DevGraphEvent[] = [];
  readonly #listeners = new Set<(event: DevGraphEvent) => void>();
  readonly #moduleCaches = new WeakMap<
    DevModuleImporter<unknown>,
    Map<string, DevModuleCacheEntry>
  >();
  readonly #state = new Map<symbol, unknown>();
  readonly #modulePaths = new Set<string>();
  readonly #moduleRevisions = new Map<string, DevModuleRevision>();
  readonly #sourceErrors = new Map<string, Map<string, DevSourcePosition>>();
  readonly #sources = new Map<string, DevSource>();
  readonly #serverId = randomUUID();
  #edits = 0;
  /** The sources already read during `readSourcesOnce`. */
  #sourcesRead: Set<string> | undefined;
  #eventSequence = 0;
  #revision = 0;
  #snapshot: Snapshot;

  constructor(initialSnapshot: Snapshot) {
    this.#snapshot = initialSnapshot;
  }

  get events(): DevGraphEvent[] {
    return [...this.#events];
  }

  get revision(): number {
    return this.#revision;
  }

  get metrics(): DevGraphMetrics {
    return {
      events: this.#events.length,
      modules: this.#modulePaths.size,
      revision: this.#revision,
    };
  }

  get snapshot(): Snapshot {
    return this.#snapshot;
  }

  commit(snapshot: Snapshot): void {
    this.#snapshot = snapshot;
    this.#revision += 1;
    this.#publish({ type: "ready" });
  }

  diagnoseTransformError(entryPath: string, message: string): DevSourcePosition | undefined {
    const pending = [normalizeModulePath(entryPath)];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const path = pending.shift();
      if (!path || visited.has(path)) {
        continue;
      }
      visited.add(path);
      const loader = sourceLoader(path);
      if (loader === undefined) {
        continue;
      }
      try {
        const source = readFileSync(path, "utf8");
        const { imports, transpiler } = resolveDevSourceImports(source, path, loader);
        this.recordImports(path, imports);
        try {
          transpiler.transformSync(source, loader);
        } catch (error) {
          const position = transformErrorPosition(error, message, path);
          if (position) {
            return position;
          }
        }
        pending.push(...imports);
      } catch {
        // A removed or unreadable source cannot contribute a diagnostic.
      }
    }
  }

  async importModule<Module>(
    path: string,
    sourceVersion: string,
    importModule: DevModuleImporter<Module>
  ): Promise<Module> {
    const modulePath = normalizeModulePath(path);
    this.#modulePaths.add(modulePath);
    const importer = importModule as DevModuleImporter<unknown>;
    let cache = this.#moduleCaches.get(importer);
    if (!cache) {
      cache = new Map();
      this.#moduleCaches.set(importer, cache);
    }
    const cached = cache.get(modulePath);
    if (cached?.sourceVersion === sourceVersion) {
      return cached.module as Promise<Module>;
    }

    const entry: DevModuleCacheEntry = {
      module: importModule(`${modulePath}?furin-server&t=${sourceVersion}`),
      sourceVersion,
    };
    cache.set(modulePath, entry);
    try {
      return (await entry.module) as Module;
    } catch (error) {
      if (cache.get(modulePath) === entry) {
        cache.delete(modulePath);
      }
      throw error;
    }
  }

  importChain(from: string, to: string): string[] {
    const normalizedFrom = normalizeModulePath(from);
    const normalizedTo = normalizeModulePath(to);
    if (normalizedFrom === normalizedTo) {
      return [normalizedFrom];
    }
    const pending: Array<{ chain: string[]; path: string }> = [
      { chain: [normalizedFrom], path: normalizedFrom },
    ];
    const visited = new Set([normalizedFrom]);
    while (pending.length > 0) {
      const current = pending.shift();
      if (!current) {
        break;
      }
      for (const dependency of this.#dependencies.get(current.path) ?? []) {
        const chain = [...current.chain, dependency];
        if (dependency === normalizedTo) {
          return chain;
        }
        if (!visited.has(dependency)) {
          visited.add(dependency);
          pending.push({ chain, path: dependency });
        }
      }
    }
    return [normalizedFrom];
  }

  dependsOn(from: string, to: string): boolean {
    const normalizedTo = normalizeModulePath(to);
    return this.importChain(from, normalizedTo).includes(normalizedTo);
  }

  sourceDependencies(from: string): string[] {
    const pending = [normalizeModulePath(from)];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const path = pending.pop();
      if (path === undefined || visited.has(path)) {
        continue;
      }
      visited.add(path);
      pending.push(...(this.#dependencies.get(path) ?? []));
    }
    return [...visited];
  }

  clearSourceErrors(path: string): void {
    const modulePath = normalizeModulePath(path);
    for (const [message, positions] of this.#sourceErrors) {
      positions.delete(modulePath);
      if (positions.size === 0) {
        this.#sourceErrors.delete(message);
      }
    }
  }

  publishError(error: DevErrorPayload): Extract<DevGraphEvent, { type: "error" }> {
    const latest = this.#events.at(-1);
    if (latest?.type === "error" && JSON.stringify(latest.error) === JSON.stringify(error)) {
      return latest;
    }
    return this.#publish({ error, type: "error" }) as Extract<DevGraphEvent, { type: "error" }>;
  }

  recordImports(importer: string, imports: string[]): void {
    const path = normalizeModulePath(importer);
    // An import of a removed source no longer resolves, so it is not in
    // `imports`: keep it, or restoring the source would leave its importer broken.
    const removed = [...(this.#dependencies.get(path) ?? [])].filter(
      (dependency) => !existsSync(dependency)
    );
    const dependencies = new Set([...imports.map(normalizeModulePath), ...removed]);
    this.#dependencies.set(path, dependencies);
    for (const dependency of dependencies) {
      // The importer is about to load this source: an edit from now on is one
      // it has not seen, even if nothing versions the importer before then.
      if (!this.#sources.has(dependency)) {
        this.#observeSource(dependency);
      }
    }
  }

  recordSourceError(message: string, position: DevSourcePosition): void {
    let positions = this.#sourceErrors.get(message);
    if (!positions) {
      positions = new Map();
      this.#sourceErrors.set(message, positions);
    }
    const file = normalizeModulePath(position.file);
    positions.set(file, { ...position, file });
  }

  sourceError(message: string, entryPath: string): DevSourcePosition | undefined {
    const positions = this.#sourceErrors.get(message);
    if (!positions) {
      return;
    }
    for (const position of positions.values()) {
      if (this.dependsOn(entryPath, position.file)) {
        return position;
      }
    }
  }

  sourceVersion(path: string): string {
    const modulePath = normalizeModulePath(path);
    const changedAt = this.sourceDependencies(modulePath).reduce(
      (latest, source) => Math.max(latest, this.#observeSource(source).changedAt),
      0
    );
    const current = this.#moduleRevisions.get(modulePath);
    const revision =
      current && changedAt <= current.checkedAt ? current.revision : (current?.revision ?? 0) + 1;
    this.#moduleRevisions.set(modulePath, { checkedAt: this.#edits, revision });
    return String(revision);
  }

  /**
   * Reads each source at most once while `run` versions modules. A page that
   * versions its imports would otherwise read what they share once per import.
   * The next reading sees an edit that lands meanwhile.
   */
  readSourcesOnce<Result>(run: () => Result): Result {
    this.#sourcesRead = new Set();
    try {
      return run();
    } finally {
      this.#sourcesRead = undefined;
    }
  }

  /** Reads a source's stamp. A first reading is a discovery, not an edit. */
  #observeSource(path: string): DevSource {
    const known = this.#sources.get(path);
    if (known && this.#sourcesRead?.has(path)) {
      return known;
    }
    this.#sourcesRead?.add(path);
    const stamp = sourceStamp(path);
    if (known?.stamp === stamp) {
      return known;
    }
    if (known) {
      this.#edits += 1;
    }
    const source = { changedAt: known ? this.#edits : 0, stamp };
    this.#sources.set(path, source);
    return source;
  }

  state<Value>(key: symbol, initialize: () => Value): Value {
    if (this.#state.has(key)) {
      return this.#state.get(key) as Value;
    }
    const value = initialize();
    this.#state.set(key, value);
    return value;
  }

  subscribe(
    after: number,
    serverId: string | undefined,
    listener: (event: DevGraphEvent) => void
  ): { replay: DevGraphEvent[]; unsubscribe: () => void } {
    this.#listeners.add(listener);
    const cursor = serverId === this.#serverId ? after : 0;
    return {
      replay: this.#events.filter((event) => event.id > cursor),
      unsubscribe: () => {
        this.#listeners.delete(listener);
      },
    };
  }

  #publish(event: { error: DevErrorPayload; type: "error" } | { type: "ready" }): DevGraphEvent {
    this.#eventSequence += 1;
    const complete = {
      ...event,
      id: this.#eventSequence,
      revision: this.#revision,
      serverId: this.#serverId,
      version: DEV_ERROR_PROTOCOL_VERSION,
    } as DevGraphEvent;
    this.#events.push(complete);
    if (this.#events.length > EVENT_LIMIT) {
      this.#events.shift();
    }
    for (const listener of this.#listeners) {
      try {
        listener(complete);
      } catch {
        // A closing development socket must not abort an atomic graph commit.
      }
    }
    return complete;
  }
}

function sourceLoader(path: string): "js" | "jsx" | "ts" | "tsx" | undefined {
  return SCRIPT_FILE_FILTER.test(path) ? detectLoaderFromPath(path) : undefined;
}

const DEV_GRAPH_STATE = Symbol.for("@teyik0/furin/dev-graph");
const DEVELOPMENT_GRAPHS = Symbol.for("@teyik0/furin/development-graph-registry");

function developmentGraphMap(): WeakRegistry<DevGraph<DevelopmentRouteSnapshot | null>> {
  const existing = Reflect.get(globalThis, DEVELOPMENT_GRAPHS);
  if (existing) {
    return existing as WeakRegistry<DevGraph<DevelopmentRouteSnapshot | null>>;
  }
  const graphs = new WeakRegistry<DevGraph<DevelopmentRouteSnapshot | null>>();
  const legacyKey = Symbol.for("@teyik0/furin/development-graphs");
  const legacy = Reflect.get(globalThis, legacyKey) as
    | Map<string, DevGraph<DevelopmentRouteSnapshot | null>>
    | undefined;
  if (legacy) {
    for (const graph of legacy.values()) {
      graphs.add(graph);
    }
    legacy.clear();
    Reflect.deleteProperty(globalThis, legacyKey);
  }
  Reflect.set(globalThis, DEVELOPMENT_GRAPHS, graphs);
  return graphs;
}

const MODULE_VERSION_GRAPH = Symbol.for("@teyik0/furin/module-version-graph");

/**
 * Bun's ESM registry is process-wide and outlives runtimes and hot reloads, so
 * a module's `?t=` version must come from one process-wide sequence: every
 * importer then resolves an edited module to the same instance.
 */
export function moduleVersionGraph(): DevGraph<null> {
  const existing = Reflect.get(globalThis, MODULE_VERSION_GRAPH);
  if (existing) {
    return existing as DevGraph<null>;
  }
  const graph = new DevGraph<null>(null);
  Reflect.set(globalThis, MODULE_VERSION_GRAPH, graph);
  return graph;
}

export function developmentGraphs(): DevGraph<DevelopmentRouteSnapshot | null>[] {
  return [...developmentGraphMap().values()];
}

export function devGraph(
  instance: FurinInstance | undefined
): DevGraph<DevelopmentRouteSnapshot | null> {
  const target = instance ?? currentInstance();
  const graphs = developmentGraphMap();
  const existing = target.state.get(DEV_GRAPH_STATE);
  if (existing !== undefined) {
    const graph = existing as DevGraph<DevelopmentRouteSnapshot | null>;
    graphs.add(graph);
    return graph;
  }
  const graph = new DevGraph<DevelopmentRouteSnapshot | null>(null);
  target.state.set(DEV_GRAPH_STATE, graph);
  graphs.add(graph);
  return graph;
}

export function releaseDevGraph(instance: FurinInstance): void {
  const graph = instance.state.get(DEV_GRAPH_STATE) as
    | DevGraph<DevelopmentRouteSnapshot | null>
    | undefined;
  if (graph) {
    developmentGraphMap().delete(graph);
  }
}
