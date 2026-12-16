import { fromCrossJSON } from "seroval";
import {
  type QueryHandoff,
  type QueryIdentity,
  type QueryReadIdentity,
  type QuerySeed,
  queryTag,
  queryTags,
  queryUrl,
} from "../shared/sync-query.ts";
import { createRequestId } from "./request-id.ts";

export const LIVE_QUERY = Symbol.for("furin.query.live.v1");

export interface ReadResult {
  data: unknown;
  error: unknown;
  identity?: QueryReadIdentity;
  local?: boolean;
  response?: Response;
}

export interface ReadReference {
  application?: object;
  client: QueryStore;
  load: (options: unknown) => Promise<ReadResult>;
  /** The GET's path under the client's base (`/products`), the same on server and browser. */
  path: string;
  url: string;
}

/** A synced GET: awaitable like the GET, subscribable by `useQuery`, a key for `cache.update`. */
export interface LiveQuery<Result extends ReadResult> extends Promise<Result> {
  readonly [LIVE_QUERY]: { options: unknown; reference: ReadReference };
}

export interface QuerySnapshot {
  data: unknown;
  error: unknown;
  isFetching: boolean;
}

interface QueryEntry {
  base: unknown;
  client?: QueryStore;
  /**
   * A server-rendered `useQuery` read it: hand it off to the browser, once. "empty": one rendered
   * it before it loaded, so the browser must hydrate that markup without its data.
   */
  handoff?: "consumed" | "empty" | "sent";
  identity?: QueryReadIdentity;
  listeners: Set<() => void>;
  load?: () => Promise<ReadResult>;
  local?: boolean;
  promise?: Promise<void>;
  snapshot: QuerySnapshot;
  /** The server URL of the loader seed its data comes from; none once its own GET answered. */
  source?: string;
  stale: boolean;
  version: number;
}

export interface QueryProjection {
  onRemove?: () => void;
  pending: boolean;
  transforms: Map<QueryEntry, (data: unknown) => unknown>;
}

/** `source`: the server URL of a loader seed; a document block has none. */
interface PendingHandoff extends QueryHandoff {
  source?: string;
}

interface QueryEnvironment {
  onRead: () => void;
  origin: string;
  store: QueryStore;
}

const PRIVATE_SNAPSHOT: QuerySnapshot = { data: undefined, error: null, isFetching: false };

const SERVER_ENVIRONMENT = Symbol.for("furin.query.environment.v1");
const environmentGlobal = globalThis as typeof globalThis & {
  [SERVER_ENVIRONMENT]?: () => QueryEnvironment | undefined;
};

/** @internal Installed by the server loader context; no server imports enter the browser bundle. */
export function setServerQueryEnvironment(read: () => QueryEnvironment | undefined): void {
  environmentGlobal[SERVER_ENVIRONMENT] = read;
}

export function currentQueryEnvironment(): QueryEnvironment | undefined {
  return environmentGlobal[SERVER_ENVIRONMENT]?.();
}

function readUrl(reference: ReadReference, options: unknown): string {
  const url = new URL(reference.url);
  const query = (options as { query?: { [key: string]: unknown } } | undefined)?.query;
  const append = (key: string, value: unknown) => {
    if (value === undefined || value === null) {
      return;
    }
    let serialized = String(value);
    if (value instanceof Date) {
      serialized = value.toISOString();
    } else if (typeof value === "object") {
      serialized = JSON.stringify(value);
    }
    url.searchParams.append(key, serialized);
  };
  for (const [key, value] of Object.entries(query ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) {
        append(key, item);
      }
    } else {
      append(key, value);
    }
  }
  url.searchParams.sort();
  return url.href;
}

export interface SentRead {
  data: unknown;
  identity: QueryReadIdentity | undefined;
  url: string;
}

/** Stores shared by every visitor (ISR, SSG): their session-bound reads stay private. */
const publicPages = new WeakSet<QueryStore>();

export class QueryStore {
  private readonly entries = new Map<string, QueryEntry>();
  private requests: { client: QueryStore; options: string; url: string; key: string }[] = [];
  private readonly optionObjects = new WeakMap<object, number>();
  private readonly requestScope = createRequestId();
  private nextRequest = 0;
  private nextOptionObject = 0;
  private revisionValue = 0;
  private readonly projections = new Set<QueryProjection>();
  /** Default-variant keys and their path under the client's base. */
  private readonly paths = new Map<string, string>();
  /** Reads handed off by the server, waiting for the first matching read of this browser. */
  private readonly handoffs = new Map<string, PendingHandoff>();
  private handoffSource: (() => QueryHandoff[]) | undefined;
  /** Invalidations the document's unread handoff blocks may predate (browser stores only). */
  private readonly invalidatedTags = new Set<string>();
  private invalidatedReads: "all" | "untagged" | undefined;
  private session: string | undefined;
  private epoch = 0;
  /** Counts invalidations, so seeds fetched across one cannot restore a read it covered. */
  private invalidations = 0;
  private readonly origin: string | undefined;
  private readonly pageCookie: string | undefined;

  /** `pageCookie`: the server page request's cookie, for loader stores that may read it. */
  constructor(origin: string | undefined, pageCookie: string | undefined) {
    this.origin = origin;
    this.pageCookie = pageCookie;
  }

  /** The store of loaders that cannot read the request: what they render is cached for everyone. */
  static forPublicPage(origin: string): QueryStore {
    const store = new QueryStore(origin, undefined);
    publicPages.add(store);
    return store;
  }

  private key(url: string): string {
    const absolute = new URL(url, this.origin);
    return (
      queryUrl(absolute.href, undefined) +
      (absolute.hash.startsWith("#furin-query:") ? absolute.hash : "")
    );
  }

  private optionValue(value: unknown): unknown {
    if (value instanceof Headers) {
      return [...value.entries()].sort(([left], [right]) => left.localeCompare(right));
    }
    if (Array.isArray(value)) {
      return value.map((entry) => this.optionValue(entry));
    }
    if (
      value !== null &&
      typeof value === "object" &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    ) {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, entry]) => entry !== undefined)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, entry]) => [key, this.optionValue(entry)])
      );
    }
    if ((value !== null && typeof value === "object") || typeof value === "function") {
      let id = this.optionObjects.get(value);
      if (id === undefined) {
        this.nextOptionObject += 1;
        id = this.nextOptionObject;
        this.optionObjects.set(value, id);
      }
      return { object: id };
    }
    return value;
  }

  private headerValue(value: unknown): unknown {
    if (value instanceof Headers) {
      return Object.fromEntries(value.entries());
    }
    if (typeof value === "function") {
      return value;
    }
    if (Array.isArray(value)) {
      if (value.length === 2 && typeof value[0] === "string") {
        try {
          return [value[0].toLowerCase(), String(value[1])];
        } catch {
          return value;
        }
      }
      return value.map((source) => this.headerValue(source));
    }
    if (value !== null && typeof value === "object") {
      try {
        return Object.fromEntries(
          Object.entries(value).map(([name, header]) => [name.toLowerCase(), String(header)])
        );
      } catch {
        return value;
      }
    }
    return value;
  }

  /**
   * The page request's own cookie is the browser's: the browser sends it with the same read, so
   * it does not make it a different variant. Any other header is one the browser would not send.
   */
  private withoutPageCookie(value: unknown): unknown {
    // Eden sends a forwarded absent cookie as "undefined", as `headerValue` does.
    const cookie = String(this.pageCookie);
    if (Array.isArray(value)) {
      if (value.length === 2 && typeof value[0] === "string") {
        return value[0] === "cookie" && value[1] === cookie ? undefined : value;
      }
      const own = value
        .map((source) => this.withoutPageCookie(source))
        .filter((source) => source !== undefined);
      return own.length === 0 ? undefined : own;
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    const own = Object.entries(value).filter(
      ([name, header]) => name !== "cookie" || header !== cookie
    );
    return own.length === 0 ? undefined : Object.fromEntries(own);
  }

  /** Options affect cache identity without exposing credentials in URLs or cache keys. */
  readKey(reference: ReadReference, options: unknown): string {
    const url = readUrl(reference, options);
    const requestOptions = Object.fromEntries(
      Object.entries(options ?? {})
        .filter(([option]) => option !== "query" && option !== "select")
        .map(([option, value]) => [
          option,
          option === "headers" ? this.withoutPageCookie(this.headerValue(value)) : value,
        ])
        .filter(([, value]) => value !== undefined)
    );
    const signature = JSON.stringify(this.optionValue(requestOptions));
    const existing = this.requests.find(
      (request) =>
        request.url === url && request.client === reference.client && request.options === signature
    );
    if (existing) {
      // A seed hydrated after this read began (a resolved deferred field) still applies.
      if (existing.key === url && this.handoffs.size > 0) {
        this.adopt(url, reference.path + new URL(url).search, false);
      }
      return existing.key;
    }
    const useUrl =
      signature === "{}" &&
      !this.requests.some((request) => request.url === url && request.key === url);
    if (!useUrl) {
      this.nextRequest += 1;
    }
    const key = useUrl ? url : `${url}#furin-query:${this.requestScope}:${this.nextRequest}`;
    this.requests.push({ client: reference.client, options: signature, url, key });
    if (useUrl) {
      const path = reference.path + new URL(url).search;
      this.paths.set(this.key(key), path);
      this.adopt(key, path, true);
    }
    return key;
  }

  /** A default-variant read starts from the server's handoff of the same path, without a GET. */
  private adopt(url: string, path: string, readDocument: boolean): void {
    if (readDocument && this.handoffSource && !this.handoffs.has(path)) {
      this.receive(this.handoffSource().filter((block) => !this.predates(block)));
    }
    const handoff = this.handoffs.get(path);
    // A GET in flight answers for this read's own API; the handoff stays in case it fails.
    if (!handoff || this.entries.get(this.key(url))?.promise) {
      return;
    }
    this.handoffs.delete(path);
    if (this.otherSession(handoff)) {
      return;
    }
    if (handoff.identity?.session !== undefined) {
      this.setSession(handoff.identity.session, url);
    }
    const entry = this.entry(url);
    if (entry.base !== undefined) {
      return;
    }
    entry.base = handoff.data;
    entry.identity = handoff.identity;
    entry.handoff = "sent";
    entry.source = handoff.source;
    entry.stale = false;
    entry.version += 1;
    entry.snapshot = { data: handoff.data, error: null, isFetching: false };
  }

  /** Queues server handoffs; each is adopted by the first read of its path. */
  receive(handoffs: readonly PendingHandoff[]): void {
    for (const handoff of handoffs) {
      this.handoffs.delete(handoff.path);
      this.handoffs.set(handoff.path, handoff);
      if (this.handoffs.size > 100) {
        this.handoffs.delete(this.handoffs.keys().next().value as string);
      }
    }
  }

  /** A handoff for another session than this store's must not restore its data. */
  private otherSession({ identity }: QueryHandoff): boolean {
    return (
      identity?.session !== undefined &&
      this.session !== undefined &&
      identity.session !== this.session
    );
  }

  /** A document block rendered before an invalidation or for another session is stale. */
  private predates(handoff: QueryHandoff): boolean {
    const { identity } = handoff;
    return (
      this.otherSession(handoff) ||
      this.invalidatedReads === "all" ||
      (identity
        ? queryTags(identity).some((tag) => this.invalidatedTags.has(tag))
        : this.invalidatedReads === "untagged")
    );
  }

  /** Where later handoffs arrive from: the document keeps streaming them after mount. */
  receiveFrom(source: () => QueryHandoff[]): void {
    this.handoffSource = source;
  }

  /** A server-rendered `useQuery` rendered this read: the browser will read it too. */
  consume(url: string): void {
    const key = this.key(url);
    // The browser hydrates from what the server marked; it never marks reads itself.
    if (typeof window !== "undefined" || !this.paths.has(key)) {
      return;
    }
    const entry = this.entry(url);
    if (entry.handoff === undefined) {
      entry.handoff = entry.base === undefined ? "empty" : "consumed";
    }
  }

  /** Consumed reads not yet handed off, for the document to stream before the markup using them. */
  drainHandoffs(): QueryHandoff[] {
    return [...this.entries].flatMap(([key, entry]) => {
      const path = this.paths.get(key);
      if (entry.handoff !== "consumed" || path === undefined) {
        return [];
      }
      entry.handoff = "sent";
      return [{ data: entry.base, identity: entry.identity, path }];
    });
  }

  private entry(url: string): QueryEntry {
    const key = this.key(url);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        base: undefined,
        listeners: new Set(),
        snapshot: { data: undefined, error: null, isFetching: false },
        stale: true,
        version: 0,
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private publish(entry: QueryEntry): void {
    let data = entry.base;
    for (const projection of this.projections) {
      const transform = projection.transforms.get(entry);
      if (transform && data !== undefined) {
        data = transform(data);
      }
    }
    entry.snapshot = { ...entry.snapshot, data };
    // Before any listener: a listener reading `revision()` must see this publish.
    this.revisionValue += 1;
    for (const listener of entry.listeners) {
      listener();
    }
  }

  revision = (): number => this.revisionValue;

  observe(url: string, result: ReadResult, epoch: number, version?: number): void {
    const existing = this.entries.get(this.key(url));
    if (
      epoch !== this.epoch ||
      result.error !== null ||
      (existing &&
        (this.pending(existing) || (version !== undefined && existing.version !== version)))
    ) {
      return;
    }
    const header = result.response?.headers.get("x-furin-query");
    const identity =
      result.identity ?? (header ? (JSON.parse(header) as QueryReadIdentity) : undefined);
    this.observeSession(identity, url);
    const entry = this.entry(url);
    entry.base = result.data;
    entry.version += 1;
    entry.identity = identity;
    entry.local = result.local ?? result.response?.url === "";
    entry.source = undefined;
    entry.stale = false;
    entry.snapshot = { data: result.data, error: null, isFetching: false };
    for (const projection of this.projections) {
      if (!projection.pending) {
        projection.transforms.delete(entry);
        if (projection.transforms.size === 0) {
          this.projections.delete(projection);
          projection.onRemove?.();
        }
      }
    }
    this.publish(entry);
    if (this.entries.size > 100) {
      const oldest = [...this.entries].find(
        ([, item]) =>
          item !== entry && item.listeners.size === 0 && !item.promise && !this.pending(item)
      );
      if (oldest) {
        this.entries.delete(oldest[0]);
        this.handoffs.delete(this.paths.get(oldest[0]) ?? "");
        this.paths.delete(oldest[0]);
        this.requests = this.requests.filter((request) => this.key(request.key) !== oldest[0]);
      }
    }
  }

  /** A public read (no session) is the same for every visitor: it never sets the store's session. */
  private observeSession(identity: QueryReadIdentity | undefined, url: string): void {
    if (identity?.session === undefined) {
      return;
    }
    this.setSession(identity.session, url);
    // Like a variant with credentials: neither rendered nor handed off from a shared page.
    if (publicPages.has(this)) {
      this.paths.delete(this.key(url));
    }
  }

  private setSession(session: string, url: string): void {
    let keys: Set<string> | undefined;
    if (new URL(url, this.origin).hash.startsWith("#furin-query:")) {
      const key = this.key(url);
      const request = this.requests.find((item) => this.key(item.key) === key);
      keys = new Set(
        request
          ? this.requests
              .filter((item) => item.client === request.client && item.options === request.options)
              .map((item) => this.key(item.key))
          : [key]
      );
    }
    const entries = [...this.entries]
      .filter(([key]) => keys === undefined || keys.has(key))
      .map(([, entry]) => entry);
    const changed =
      keys === undefined
        ? this.session !== undefined && this.session !== session
        : entries.some(
            (entry) => entry.identity?.session !== undefined && entry.identity.session !== session
          );
    if (changed) {
      this.epoch += 1;
      for (const projection of this.projections) {
        for (const entry of entries) {
          projection.transforms.delete(entry);
        }
        if (projection.transforms.size === 0) {
          this.projections.delete(projection);
          projection.onRemove?.();
        }
      }
      for (const entry of entries) {
        entry.base = undefined;
        entry.identity = undefined;
        entry.stale = true;
        entry.version += 1;
        entry.snapshot = { data: undefined, error: null, isFetching: false };
        this.publish(entry);
      }
    }
    if (keys === undefined) {
      this.session = session;
    }
  }

  generation(): number {
    return this.epoch;
  }

  /** Fence in-flight responses without removing active observers or their loaders. */
  clear(preserveData?: boolean): void {
    this.epoch += 1;
    this.handoffs.clear();
    this.invalidatedReads = "all";
    if (!preserveData) {
      this.session = undefined;
    }
    this.projections.clear();
    for (const entry of this.entries.values()) {
      if (!preserveData) {
        entry.base = undefined;
        entry.identity = undefined;
      }
      entry.promise = undefined;
      entry.stale = true;
      entry.version += 1;
      entry.snapshot = { data: entry.base, error: null, isFetching: false };
      this.publish(entry);
    }
  }

  dispose(): void {
    this.epoch += 1;
    for (const entry of this.entries.values()) {
      entry.listeners.clear();
    }
    this.entries.clear();
    this.handoffs.clear();
    this.paths.clear();
    this.requests = [];
    this.projections.clear();
  }

  setError(url: string, error: unknown): void {
    const entry = this.entry(url);
    entry.base = undefined;
    entry.stale = false;
    entry.version += 1;
    entry.snapshot = { data: undefined, error, isFetching: false };
    for (const projection of this.projections) {
      projection.transforms.delete(entry);
    }
    this.publish(entry);
  }

  version(url: string): number {
    return this.entry(url).version;
  }

  snapshot(url: string): QuerySnapshot {
    return this.entry(url).snapshot;
  }

  /**
   * What server rendering and hydration see: only default variants, which the browser adopts.
   * A variant with request-specific credentials stays private to the loader that read it.
   */
  /** What server markup shows: never a private variant, nor a read one consumer showed empty. */
  serverSnapshot(url: string): QuerySnapshot {
    const key = this.key(url);
    return this.paths.has(key) && this.entries.get(key)?.handoff !== "empty"
      ? this.snapshot(url)
      : PRIVATE_SNAPSHOT;
  }

  subscribe(url: string, listener: () => void): () => void {
    const entry = this.entry(url);
    entry.listeners.add(listener);
    return () => entry.listeners.delete(listener);
  }

  bind(url: string, load: () => Promise<ReadResult>, client?: QueryStore): void {
    const entry = this.entry(url);
    if (client && entry.client && client !== entry.client) {
      entry.base = undefined;
      entry.identity = undefined;
      entry.stale = true;
      entry.version += 1;
      entry.snapshot = { data: undefined, error: null, isFetching: false };
      for (const projection of this.projections) {
        projection.transforms.delete(entry);
      }
    }
    entry.client = client ?? entry.client;
    entry.load = load;
  }

  private pending(entry: QueryEntry): boolean {
    return [...this.projections].some(
      (projection) => projection.pending && projection.transforms.has(entry)
    );
  }

  fetch(url: string): Promise<void> {
    const entry = this.entry(url);
    if (entry.promise) {
      return entry.promise;
    }
    if (!(entry.stale && entry.load) || this.pending(entry)) {
      return Promise.resolve();
    }
    const { version } = entry;
    const { epoch } = this;
    entry.snapshot = { ...entry.snapshot, isFetching: true };
    this.publish(entry);
    const promise = Promise.resolve()
      .then(() => entry.load?.())
      .then((result) => {
        if (!result || epoch !== this.epoch || version !== entry.version || this.pending(entry)) {
          return;
        }
        if (result.error === null) {
          this.observe(url, result, epoch);
        } else {
          entry.snapshot = { ...entry.snapshot, error: result.error };
        }
      })
      .catch((error: unknown) => {
        if (epoch === this.epoch && version === entry.version) {
          entry.snapshot = { ...entry.snapshot, error };
        }
      })
      .finally(() => {
        if (entry.promise !== promise) {
          return;
        }
        entry.promise = undefined;
        entry.snapshot = { ...entry.snapshot, isFetching: false };
        this.publish(entry);
        if (
          entry.stale &&
          (version !== entry.version || epoch !== this.epoch) &&
          entry.listeners.size > 0
        ) {
          this.fetch(url);
        }
      });
    entry.promise = promise;
    return promise;
  }

  invalidate(identities: readonly QueryIdentity[]): boolean {
    const tags = new Set(identities.map(queryTag));
    let affected = false;
    this.invalidations += 1;
    if (this.handoffSource) {
      for (const tag of tags) {
        this.invalidatedTags.add(tag);
      }
      if (identities.length > 0) {
        this.invalidatedReads ??= "untagged";
      }
    }
    for (const [path, handoff] of this.handoffs) {
      if (
        handoff.identity
          ? queryTags(handoff.identity).some((tag) => tags.has(tag))
          : identities.length > 0
      ) {
        this.handoffs.delete(path);
      }
    }
    for (const [url, entry] of this.entries) {
      if (
        (entry.identity && queryTags(entry.identity).some((tag) => tags.has(tag))) ||
        (!entry.identity && entry.load && identities.length > 0)
      ) {
        affected = true;
        this.invalidateEntry(url, entry);
      }
    }
    return affected;
  }

  /** Another principal's change: the reads served with one of its keyed tokens. */
  invalidateTokens(tokens: readonly string[]): boolean {
    const keys = new Set(tokens);
    let affected = false;
    for (const [url, entry] of this.entries) {
      if (
        entry.identity?.tokens?.some((token) => keys.has(token)) ||
        (!entry.identity && entry.load)
      ) {
        affected = true;
        this.invalidateEntry(url, entry);
      }
    }
    return affected;
  }

  private invalidateEntry(url: string, entry: QueryEntry): void {
    entry.stale = true;
    entry.version += 1;
    if (entry.listeners.size > 0) {
      this.fetch(url);
    }
  }

  invalidateAll(): void {
    this.invalidations += 1;
    this.handoffs.clear();
    this.invalidatedReads = "all";
    for (const [url, entry] of this.entries) {
      this.invalidateEntry(url, entry);
    }
  }

  begin(): QueryProjection {
    return { pending: true, transforms: new Map() };
  }

  update(projection: QueryProjection, url: string, transform: (data: unknown) => unknown): void {
    const entry = this.entries.get(this.key(url));
    if (!entry || entry.base === undefined) {
      return;
    }
    const previous = projection.transforms.get(entry);
    projection.transforms.set(entry, previous ? (data) => transform(previous(data)) : transform);
    entry.version += 1;
    this.projections.add(projection);
    this.publish(entry);
  }

  finish(projection: QueryProjection, outcome: "success" | "error" | "ambiguous"): void {
    projection.pending = false;
    const entries = [...projection.transforms.keys()];
    if (outcome === "error") {
      this.projections.delete(projection);
      projection.onRemove?.();
    }
    for (const entry of entries) {
      this.publish(entry);
      if (outcome !== "error") {
        entry.stale = true;
      }
      const url = [...this.entries].find(([, candidate]) => candidate === entry)?.[0];
      if (url && entry.stale) {
        this.fetch(url);
      }
    }
  }

  dehydrate(): QuerySeed[] {
    return [...this.entries].flatMap(([url, entry]) => {
      if (!entry.identity || entry.base === undefined) {
        return [];
      }
      const path = this.paths.get(url);
      return [
        {
          url,
          data: entry.base,
          identity: entry.identity,
          local: entry.local,
          ...(path === undefined ? {} : { path }),
        },
      ];
    });
  }

  /** The reads the browser already has, through loader data or a handoff. */
  sentReads(): SentRead[] {
    return [...this.entries].flatMap(([url, entry]) =>
      entry.handoff === "sent" && entry.base !== undefined
        ? [{ data: entry.base, identity: entry.identity, url }]
        : []
    );
  }

  /**
   * A PPR resume renders the reads its cached shell already gave the browser, without resending.
   * A read this request already made keeps its own result.
   */
  restoreSent(reads: readonly SentRead[]): void {
    for (const { data, identity, url } of reads) {
      if (this.entries.has(this.key(url))) {
        continue;
      }
      this.observe(url, { data, error: null, identity, local: false }, this.epoch);
      const entry = this.entries.get(this.key(url));
      if (entry) {
        entry.handoff = "sent";
      }
    }
  }

  private seedUrl(seed: QuerySeed, localOrigin: string | undefined): string {
    const original = new URL(seed.url, this.origin);
    return seed.local && localOrigin
      ? new URL(original.pathname + original.search + original.hash, localOrigin).href
      : original.href;
  }

  captureHydration(): (seeds: readonly QuerySeed[], localOrigin: string | undefined) => void {
    const { epoch, invalidations } = this;
    const versions = new Map([...this.entries].map(([key, entry]) => [key, entry.version]));
    return (seeds, localOrigin) => {
      const unchanged = (key: string): boolean => {
        const version = versions.get(key);
        // A read without an entry at capture has no version an invalidation could bump.
        return version === undefined
          ? invalidations === this.invalidations && this.version(key) === 0
          : this.version(key) === version;
      };
      if (epoch === this.epoch) {
        this.hydrate(
          seeds.filter((seed) => unchanged(this.key(this.seedUrl(seed, localOrigin)))),
          localOrigin,
          unchanged
        );
      }
    };
  }

  /**
   * Brings a newer seed to the reads this browser already has of its path, on another base. Only
   * a read whose data came from the same server URL takes it. One its own GET answered may belong
   * to another API with the same path, and one in flight may predate the seed: both fetch again.
   * Returns whether the seed found its read.
   */
  private refreshByPath(
    path: string,
    source: string,
    result: ReadResult,
    unchanged: (key: string) => boolean
  ): boolean {
    // A browser on the server's base already read the seed by its URL.
    const direct = this.paths.has(source);
    let found = false;
    for (const [key, readPath] of [...this.paths]) {
      const entry = this.entries.get(key);
      if (readPath !== path || entry === undefined || entry.base === undefined) {
        continue;
      }
      const same = entry.source === source;
      found ||= same;
      if (!unchanged(key)) {
        continue;
      }
      if (same && !entry.promise) {
        this.observe(key, result, this.epoch);
        entry.source = source;
      } else if (same || (entry.source === undefined && !direct)) {
        this.invalidateEntry(key, entry);
      }
    }
    return found;
  }

  /**
   * `localOrigin`: the browser's origin, given only by browser stores. `unchanged`: whether a read
   * kept its version since the seeds were requested, given only by navigations.
   */
  hydrate(
    seeds: readonly QuerySeed[],
    localOrigin?: string,
    unchanged?: (key: string) => boolean
  ): void {
    for (const seed of seeds) {
      // Dependency-only seeds carry no body: the loader output did not expose the whole response.
      if (seed.data === undefined) {
        continue;
      }
      const url = this.seedUrl(seed, localOrigin);
      // A server store restoring a cached segment keeps the read's path for its own seeds; set
      // before `observe`, which drops it again for a session-bound read in a public page.
      if (localOrigin === undefined && seed.path !== undefined) {
        this.paths.set(this.key(url), seed.path);
      }
      const result: ReadResult = {
        data: seed.data,
        error: null,
        identity: seed.identity,
        local: seed.local ?? false,
      };
      this.observe(url, result, this.epoch);
      // The seed already travelled with the loader data: never hand it off twice.
      const entry = this.entries.get(this.key(url));
      if (entry) {
        entry.handoff = "sent";
      }
      // Only a browser adopts by path; on the server, another base is another API.
      if (localOrigin === undefined || seed.path === undefined) {
        continue;
      }
      const { data, identity, path } = seed;
      const source = this.key(url);
      if (!(unchanged && this.refreshByPath(path, source, result, unchanged))) {
        this.receive([{ data, identity, path, source }]);
      }
    }
  }
}

const readBlocks = new WeakSet<Element>();

/** The handoff blocks the document has streamed so far that no store has read yet. */
function documentHandoffs(): QueryHandoff[] {
  return [...document.querySelectorAll('script[type="application/json"][data-furin-queries]')]
    .filter((block) => !readBlocks.has(block))
    .flatMap((block) => {
      readBlocks.add(block);
      return fromCrossJSON(JSON.parse(block.textContent ?? "[]"), {}) as QueryHandoff[];
    });
}

/** The browser store reads the document's handoff blocks, including ones streamed after mount. */
export function receiveQueryHandoffs(store: QueryStore): void {
  store.receiveFrom(documentHandoffs);
}
