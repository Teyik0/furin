import type { FileRoutes, Register } from "@teyik0/furin/routes";
import { type AnyElysia, type Context, Elysia, ValidationError } from "elysia";
import type { RequestLogger } from "evlog";
import type { HeadOptions, RenderingMode } from "./client.ts";
import { applySchemaDefaults, coerceRouteInput } from "./server/router/schemas.ts";
import type { FurinSchema, FurinUnwrap, FurinUnwrapInput } from "./shared/elysia-contract.ts";
import { getSchemaValidator, isTypeBoxObjectSchema } from "./shared/elysia-contract.ts";
import type { ErrorComponent } from "./shared/error.ts";
import type { LocaleContext } from "./shared/i18n.ts";
import type { NotFoundComponent } from "./shared/not-found.ts";
import type { RemountDependency, RemountDeps } from "./shared/page-key.ts";
import type { PendingComponent, PendingOptions, RoutePending } from "./shared/pending.ts";
import type { SiteContext } from "./shared/site.ts";

type NoFields = NonNullable<unknown>;
type Awaitable<T> = Promise<T> | T;
export const FURIN_RENDER_DECORATOR = "$furinRender";

export interface FurinNativeRouteContext {
  params: unknown;
  query: unknown;
  request: Request;
  [key: string]: unknown;
}

/**
 * Identifies the page a native route handler serves, bound when the handler is
 * created: the page's route terminal in a production composition, the route
 * pattern in the development shell.
 */
export type FurinRouteKey = object | string;

/**
 * `furin({ beforeHandle })`: runs before every page document and navigation
 * data request of a mount, before loaders and the page cache. A returned
 * value (a redirect, a status) answers the request instead.
 */
export type FurinPageGuard = (context: RegisteredRequestContext<Register>) => unknown;

/** Page input that failed validation, rendered through the route's boundaries. */
export type InvalidPageInput = "params" | "query";

export type FurinRouteDispatcher = (
  context: FurinNativeRouteContext,
  route: FurinRouteKey,
  invalidInput: InvalidPageInput | undefined
) => unknown;

interface LoaderData {
  [key: string]: unknown;
}
type ReservedRenderContextKey =
  | "catch"
  | "children"
  | "finally"
  | "key"
  | keyof LocaleContext
  | "params"
  | "path"
  | "query"
  | "ref"
  | "then"
  | "toJSON";
type PublicLoaderData = LoaderData & {
  [Key in ReservedRenderContextKey]?: never;
} & {
  [Key in `__furin${string}`]?: never;
};
type RequestLoaderData = PublicLoaderData & {
  [Key in keyof Context | "log"]?: never;
};
interface SchemaValues {
  [key: string]: unknown;
}
type ParamsOf<Schema extends FurinSchema | undefined> = Schema extends FurinSchema
  ? FurinUnwrap<Schema>
  : NoFields;
type SearchInputOf<Schema extends FurinSchema | undefined> = Schema extends FurinSchema
  ? FurinUnwrapInput<Schema>
  : NoFields;
declare const privateFieldBrand: unique symbol;
declare const ssrFieldBrand: unique symbol;
declare const inheritedDataBrand: unique symbol;
declare const loaderDataBrand: unique symbol;
declare const routeContractBrand: unique symbol;
declare const noRequestLoader: unique symbol;
type PrivateField<Value> = Promise<Value> & { readonly [privateFieldBrand]: true };
interface SsrField<Value> {
  readonly [ssrFieldBrand]: Value;
}
type UnwrapSsrField<Value> = Value extends SsrField<infer Data> ? Data : Value;
type RenderParentData<Data extends LoaderData> = {
  [Key in keyof Data]: UnwrapSsrField<Data[Key]>;
};
type SsrParentData<Data extends LoaderData> = PublicParentData<Data> & {
  [Key in keyof Data as Data[Key] extends SsrField<unknown>
    ? Key
    : never]: Data[Key] extends SsrField<infer Value> ? Value : never;
};
type SsrLoaderParentData<Data extends LoaderData> = SsrParentData<Data> & {
  [Key in keyof Data as Data[Key] extends PrivateField<unknown>
    ? Key
    : never]: Data[Key] extends PrivateField<infer Value> ? Value : never;
};
interface NoRequestLoader extends LoaderData {
  readonly [noRequestLoader]: never;
}
// Distributes over `Data` (as `WithoutParentDataConflicts` does) so a loader
// returning a discriminated union stays discriminable: `Omit`/`keyof` on the
// whole union would keep only the keys shared by every variant.
type PublicParentData<Data extends LoaderData> = Data extends unknown
  ? Omit<
      Data,
      {
        [Key in keyof Data]: Data[Key] extends
          | PrivateField<unknown>
          | SsrField<unknown>
          | { parentType: PrivateField<unknown> }
          | { parentType: SsrField<unknown> }
          | { loaderType: PrivateField<unknown> }
          | { loaderType: SsrField<unknown> }
          ? Key
          : never;
      }[keyof Data]
    >
  : never;
type RequestDataOfRoute<Route> = Route extends { requestLoader: infer RequestLoaderFn }
  ? NonNullable<RequestLoaderFn> extends (...args: never[]) => infer Result
    ? Awaited<Result> extends NoRequestLoader
      ? NoFields
      : Awaited<Result>
    : NoFields
  : NoFields;
type InheritedDataOfRoute<Route> = Route extends {
  readonly [inheritedDataBrand]?: infer Data;
}
  ? NonNullable<Data> extends LoaderData
    ? NonNullable<Data>
    : NoFields
  : NoFields;
type OwnDataOfRoute<Route> = Route extends { loader: (...args: never[]) => infer Result }
  ? Awaited<Result> extends LoaderData
    ? Awaited<Result>
    : NoFields
  : NoFields;
type DataOfRoute<Route> = WithoutParentDataConflicts<
  WithoutParentDataConflicts<
    InheritedDataOfRoute<Route>,
    "ssr" extends (Route extends { mode: infer Mode } ? Mode : never)
      ? SsrData<OwnDataOfRoute<Route>>
      : OwnDataOfRoute<Route>
  >,
  {
    [Key in keyof RequestDataOfRoute<Route>]: PrivateField<Awaited<RequestDataOfRoute<Route>[Key]>>;
  }
>;
// A mapped type over a type parameter distributes over a union; mapped inline
// over `OwnDataOfRoute<Route>` it would keep only the shared keys.
type SsrData<Data extends LoaderData> = {
  [Key in keyof Data]: SsrField<Data[Key]>;
};
type PromisedData<Data extends LoaderData> = {
  [Key in keyof Data]: Promise<Awaited<Data[Key]>>;
};

interface RequestLoaderContextBase<Params, Query> {
  readonly cookies: { get: (name: string) => unknown };
  readonly headers: {
    entries: () => IterableIterator<[string, string]>;
    get: (name: string) => string | null;
    has: (name: string) => boolean;
  };
  readonly log: RequestLogger;
  readonly params: Params;
  readonly path: string;
  readonly query: Query;
  readonly request: Request;
}

/**
 * What a `requestLoader()` reads; `locale` and `site` once the application
 * registers them.
 */
export type RequestLoaderContext<Params = NoFields, Query = NoFields> = RequestLoaderContextBase<
  Params,
  Query
> &
  LocaleContext &
  SiteContext;

interface SharedRouteConfig {
  tags?: readonly string[];
}

/**
 * Pages with `staticParams()`: `false` answers any other param value with the
 * not-found boundary (404) instead of rendering and caching it on demand.
 */
interface DynamicParamsConfig {
  dynamicParams?: boolean;
}

type RenderingConfig = SharedRouteConfig &
  (
    | {
        dynamicParams?: never;
        expire?: never;
        mode: "ssr";
        revalidate?: never;
      }
    | (DynamicParamsConfig & {
        expire?: never;
        mode: "ssg";
        revalidate?: never;
      })
    | (DynamicParamsConfig & {
        /**
         * Age (s) from which a cached render is rendered again before the
         * response, like Next.js's `cacheLife({ expire })`. From `revalidate`
         * to `expire`, it is served stale while it renders in the background.
         * Without it, a stale render is served whatever its age.
         */
        expire?: number;
        mode: "isr";
        revalidate: number;
      })
  );

export type DefineRouteConfig<Params = NoFields, Query = NoFields> = RenderingConfig & {
  remountDeps?: RemountDeps<Params, Query>;
  /**
   * SSR layouts and the root: how long (ms) a client navigation to another
   * page under this layout, with the same params and query, keeps the
   * layout data it already holds instead of running its loader again.
   * Default `0`: the loader runs on every navigation.
   */
  staleTime?: number;
};

type ConfigFor<Params, Query> = DefineRouteConfig<Params, Query>;

type StaticParamsContext<ParentParams, ParentData extends LoaderData> = {
  /** Under `furin({ i18n })`, `locale`: one call per live locale. */
  params: Partial<ParentParams> & LocaleContext;
} & PromisedData<PublicParentData<ParentData>>;

type StaticParamsResult<Params, ParentParams> = Omit<Params, keyof ParentParams> & Partial<Params>;

type StaticParams<Params, ParentParams, ParentData extends LoaderData> = (
  context: StaticParamsContext<ParentParams, ParentData>
) => Awaitable<readonly StaticParamsResult<Params, ParentParams>[]>;

interface ErasedStaticParamsContext {
  params: unknown;
  [key: string]: unknown;
}

type RouteMetadata = RenderingConfig & {
  staleTime?: number;
  remountDeps?: (context: never) => readonly RemountDependency[];
  staticParams?: (context: ErasedStaticParamsContext) => Awaitable<readonly unknown[]>;
};

type PublicLoaderContext<Params, Query> = LocaleContext &
  SiteContext & {
    params: Params;
    query: Query;
    path: string;
    log: RequestLogger;
  } & Pick<Context, "redirect">;

/**
 * @internal The request context of the application registered through
 * `Register`: its global derive and resolve, decorators and store.
 */
export type RegisteredRequestContext<Registry> = Context<
  NoFields,
  Registry extends { app: infer App extends AnyElysia }
    ? {
        decorator: App["~Singleton"]["decorator"];
        derive: App["~Singleton"]["derive"];
        store: App["~Singleton"]["store"];
      }
    : { decorator: NoFields; derive: NoFields; store: NoFields }
>;

/** Names an SSR loader reads from the request context, never from parent data. */
type RequestContextKey = keyof RegisteredRequestContext<Register> | "log";

type LoaderContext<
  Params,
  Query,
  ParentData extends LoaderData,
  Mode extends RenderingMode = "ssr",
> = (Mode extends "ssr"
  ? LocaleContext &
      SiteContext & {
        params: Params;
        query: Query;
        log: RequestLogger;
      } & Omit<RegisteredRequestContext<Register>, "params" | "query">
  : PublicLoaderContext<Params, Query>) &
  PromisedData<Mode extends "ssr" ? SsrLoaderParentData<ParentData> : PublicParentData<ParentData>>;

/** Carries a readable message into a compile error for a forbidden builder transition. */
interface FurinTypeError<Message extends string> {
  readonly "~furinError": Message;
}

type PageRequestLoaderCheck<
  Mode extends RenderingMode,
  RequestData extends LoaderData,
  ValidComponent,
> = Mode extends "ssr"
  ? RequestData extends NoRequestLoader
    ? ValidComponent
    : FurinTypeError<"SSR pages cannot declare requestLoader(); use loader() and defer()">
  : ValidComponent;

type Loader<
  Params,
  Query,
  ParentData extends LoaderData,
  Data extends LoaderData,
  Mode extends RenderingMode = "ssr",
> = (context: LoaderContext<Params, Query, ParentData, Mode>) => Awaitable<Data>;

type RequestDataContext<RequestData extends LoaderData> = RequestData extends NoRequestLoader
  ? NoFields
  : PromisedData<RequestData>;

type RequestLoader<Params, Query, Data extends LoaderData> = (
  context: RequestLoaderContext<Params, Query>
) => Awaitable<Data>;

/**
 * Same-name parent/loader fields whose types are incompatible map to a
 * readable branded error object; compatible overrides (same-type) map to
 * `never` and are dropped from the mapped type.
 */
type ParentDataConflicts<ParentData extends LoaderData, Data extends LoaderData> = {
  [Key in keyof Data & keyof ParentData as UnwrapSsrField<Data[Key]> extends UnwrapSsrField<
    ParentData[Key]
  >
    ? never
    : Key]: {
    __furinConflict: "this loader key overwrites a parent loader key with an incompatible type";
    parentType: ParentData[Key];
    loaderType: Data[Key];
  };
};

type WithoutParentDataConflicts<
  ParentData extends LoaderData,
  Data extends LoaderData,
> = ParentData extends unknown
  ? Data extends unknown
    ? Omit<ParentData, keyof Data> &
        Omit<Data, keyof ParentDataConflicts<ParentData, Data>> &
        ParentDataConflicts<ParentData, Data>
    : never
  : never;

type RenderLoaderData<
  ParentData extends LoaderData,
  Data extends LoaderData,
> = WithoutParentDataConflicts<RenderParentData<ParentData>, Data>;

type RenderContext<
  Params,
  Query,
  ParentData extends LoaderData,
  Data extends LoaderData,
  RequestData extends LoaderData,
> = LocaleContext & {
  params: Params;
  path: string;
  query: Query;
} & WithoutParentDataConflicts<RenderLoaderData<ParentData, Data>, RequestDataContext<RequestData>>;

type Component<
  Params,
  Query,
  ParentData extends LoaderData,
  Data extends LoaderData,
  RequestData extends LoaderData,
> = (props: RenderContext<Params, Query, ParentData, Data, RequestData>) => React.ReactNode;

type LayoutComponent<
  Params,
  Query,
  ParentData extends LoaderData,
  Data extends LoaderData,
  RequestData extends LoaderData,
> = (
  props: RenderContext<Params, Query, ParentData, Data, RequestData> & {
    children: React.ReactNode;
  }
) => React.ReactNode;

type Head<
  Params,
  Query,
  ParentData extends LoaderData,
  Data extends LoaderData,
  Mode extends RenderingMode,
> = (
  context: RenderContext<
    Params,
    Query,
    Mode extends "ssr" ? SsrParentData<ParentData> : PublicParentData<ParentData>,
    Data,
    NoFields
  >
) => HeadOptions;

export function getFurinRenderer(context: object): FurinRouteDispatcher | undefined {
  const renderer = (context as { $furinRender?: unknown })[FURIN_RENDER_DECORATOR];
  return typeof renderer === "function" ? (renderer as FurinRouteDispatcher) : undefined;
}

const OUTSIDE_FURIN_ERROR =
  "[furin] route.elysia must be mounted through furin(); it has no renderer outside the Furin plugin.";

function renderPage(
  context: object,
  route: FurinRouteKey,
  invalidInput: InvalidPageInput | undefined
): unknown {
  const renderer = getFurinRenderer(context);
  if (!renderer) {
    throw new Error(OUTSIDE_FURIN_ERROR);
  }
  return renderer(context as unknown as FurinNativeRouteContext, route, invalidInput);
}

/** A page's native handler, bound to the page it renders. */
function routeHandler(route: FurinRouteKey) {
  return (context: object): unknown => renderPage(context, route, undefined);
}

/**
 * A page's params or query that fail validation (its own schemas or a
 * layout's) render through its boundaries instead of problem JSON.
 */
function invalidInputHandler(route: FurinRouteKey) {
  return (context: { error: unknown }): unknown => {
    const { error } = context;
    if (error instanceof ValidationError && (error.type === "params" || error.type === "query")) {
      return renderPage(context, route, error.type);
    }
  };
}

interface ElysiaPathParams {
  [name: string]: string | undefined;
}

/**
 * Elysia names a catch-all `*`; routes read it as `_splat`, as in TanStack
 * Start. A transform hook runs before validation, so params schemas see it.
 */
function renameSplatParam(context: { params: ElysiaPathParams | undefined }): void {
  if (context.params !== undefined && "*" in context.params) {
    const { "*": splat, ...params } = context.params;
    context.params = { ...params, _splat: splat };
  }
}

/**
 * A page answers HEAD with its GET hooks: Elysia has no HEAD fallback, and
 * Bun drops a HEAD response's body. The route's type keeps GET only.
 */
function withHead<App extends AnyElysia>(app: App, route: FurinRouteKey, hooks: object): App {
  (app as AnyElysia).head("", hooks as never, routeHandler(route) as never);
  return app;
}

function registerPlain(route: FurinRouteKey) {
  const hooks = { error: invalidInputHandler(route), transform: renameSplatParam };
  return withHead(new Elysia().get("", hooks, routeHandler(route)), route, hooks);
}

/** The development shell's schema-free page route (Elysia validates nothing). */
export function registerShellPage(route: FurinRouteKey): AnyElysia {
  return registerPlain(route);
}

function registerSchema<
  ParamsSchema extends FurinSchema,
  QuerySchema extends FurinSchema | undefined,
>(route: FurinRouteKey, paramsSchema: ParamsSchema, querySchema: QuerySchema) {
  return withHead(
    new Elysia().get(
      "",
      {
        error: invalidInputHandler(route),
        params: paramsSchema,
        query: querySchema,
        transform: renameSplatParam,
      },
      routeHandler(route)
    ),
    route,
    {
      error: invalidInputHandler(route),
      params: paramsSchema,
      query: querySchema,
      transform: renameSplatParam,
    }
  );
}

function registerQuery<QuerySchema extends FurinSchema>(
  route: FurinRouteKey,
  querySchema: QuerySchema
) {
  return withHead(
    new Elysia().get(
      "",
      { error: invalidInputHandler(route), query: querySchema, transform: renameSplatParam },
      routeHandler(route)
    ),
    route,
    { error: invalidInputHandler(route), query: querySchema, transform: renameSplatParam }
  );
}

function schemaValues(value: unknown): SchemaValues {
  return value !== null && typeof value === "object" ? (value as SchemaValues) : {};
}

function selectLayoutSchemaValues(schema: FurinSchema, value: unknown): SchemaValues {
  const values = schemaValues(value);
  if (!isTypeBoxObjectSchema(schema)) {
    return values;
  }
  const { properties } = schema;
  if (properties === null || typeof properties !== "object") {
    return values;
  }
  const selected: SchemaValues = {};
  for (const key of Object.keys(properties)) {
    if (key in values) {
      selected[key] = values[key];
    }
  }
  return selected;
}

async function validateLayoutSchema(
  type: "params" | "query",
  schema: FurinSchema,
  value: unknown
): Promise<SchemaValues> {
  const selectedValues = selectLayoutSchemaValues(schema, value);
  const selected = isTypeBoxObjectSchema(schema)
    ? coerceRouteInput(schema, applySchemaDefaults(schema, selectedValues))
    : selectedValues;
  const validator = getSchemaValidator(schema);
  if (validator?.Check(selected) === false) {
    throw new ValidationError(type, selected, [...validator.Errors(selected)], schema);
  }
  const parsed = await validator?.parse(selected, type);
  return { ...schemaValues(value), ...schemaValues(parsed) };
}

function registerLayout(
  paramsSchema: FurinSchema | undefined,
  querySchema: FurinSchema | undefined
) {
  const app = new Elysia();
  if (paramsSchema || querySchema) {
    app.derive(async (context) => ({
      params: paramsSchema
        ? await validateLayoutSchema("params", paramsSchema, context.params)
        : context.params,
      query: querySchema
        ? await validateLayoutSchema("query", querySchema, context.query)
        : context.query,
    }));
  }
  return app;
}

function withStaticParams<Params, ParentParams, ParentData extends LoaderData>(
  metadata: RouteMetadata,
  staticParams: StaticParams<Params, ParentParams, ParentData>,
  hasRequestLoader: boolean
): RouteMetadata {
  if (metadata.mode === "ssr") {
    throw new TypeError("[furin] staticParams() requires mode ssg or isr.");
  }
  if (hasRequestLoader) {
    throw new TypeError("[furin] staticParams() must be declared before requestLoader().");
  }
  if (metadata.staticParams) {
    throw new TypeError("[furin] staticParams() can only be declared once.");
  }
  return { ...metadata, staticParams: staticParams as RouteMetadata["staticParams"] };
}

function assertStaticParamsOutsideConfig(options: object): void {
  if ("staticParams" in options) {
    throw new TypeError("[furin] staticParams() must be chained after config().");
  }
}

/** `dynamicParams` limits a page to its own `staticParams()` paths. */
function assertDynamicParams(metadata: RouteMetadata, kind: RouteKind): void {
  if (metadata.dynamicParams === undefined) {
    return;
  }
  if (kind === "layout") {
    throw new TypeError(
      "[furin] dynamicParams belongs to page routes: declare it on the page config, next to its staticParams()."
    );
  }
  if (metadata.mode !== "ssg" && metadata.mode !== "isr") {
    throw new TypeError(
      "[furin] dynamicParams requires mode ssg or isr: an ssr page renders every request and caches nothing."
    );
  }
  if (metadata.staticParams === undefined) {
    throw new TypeError(
      "[furin] dynamicParams requires staticParams() on the same page: it limits the page to the paths staticParams() returns."
    );
  }
}

function assertLayoutStaleTime(options: RouteMetadata): void {
  const { staleTime } = options;
  if (staleTime === undefined) {
    return;
  }
  if (!(Number.isFinite(staleTime) && staleTime >= 0)) {
    throw new TypeError("[furin] staleTime must be a number of milliseconds, 0 or more.");
  }
  if (options.mode !== "ssr") {
    throw new TypeError(
      "[furin] staleTime keeps SSR layout data: SSG and ISR layouts already come from their cache."
    );
  }
}

function assertExpire({ expire, revalidate }: RouteMetadata): void {
  if (
    expire !== undefined &&
    !(Number.isInteger(expire) && revalidate !== undefined && expire > revalidate)
  ) {
    throw new TypeError(
      `[furin] expire must be a whole number of seconds greater than revalidate (${revalidate}).`
    );
  }
}

function assertPageRequestLoaderMode(metadata: RouteMetadata, requestLoader: unknown): void {
  if (metadata.mode === "ssr" && requestLoader !== undefined) {
    throw new TypeError(
      "[furin] SSR pages cannot declare requestLoader(); use loader() and defer()."
    );
  }
}

/**
 * Phantom type state threaded through the single route builder. Each stage
 * method returns the same `RouteChain` class narrowed with `Pick`/`Omit`, so
 * the builder has one runtime implementation and one source of inference.
 */
interface ChainState {
  /** Own public loader data (`NoFields` until `loader()`). */
  data: LoaderData;
  /** Terminals the route file allows: both for unkeyed routes, its own kind for keyed ones. */
  kind: RouteKind;
  loaded: boolean;
  mode: RenderingMode;
  params: unknown;
  parentData: LoaderData;
  parentParams: unknown;
  query: unknown;
  requestData: LoaderData;
  /** Shape of the runtime `schemas` field exposed on the route terminal. */
  schemas: RouteSchemas | undefined;
  /** Navigation input for the resolved query (schema input side). */
  search: unknown;
}

type RouteSchemas =
  | { query: FurinSchema }
  | { params: FurinSchema; query: FurinSchema | undefined };

type WithState<State extends ChainState, Patch extends Partial<ChainState>> = {
  [Key in keyof ChainState]: Key extends keyof Patch ? Patch[Key] : State[Key];
};

interface InitialState<
  Params,
  Query,
  Search,
  Schemas extends RouteSchemas | undefined,
  ParentData extends LoaderData,
  ParentParams,
  Mode extends RenderingMode,
  Kind extends RouteKind,
> {
  data: NoFields;
  kind: Kind;
  loaded: false;
  mode: Mode;
  params: Params;
  parentData: ParentData;
  parentParams: ParentParams;
  query: Query;
  requestData: NoRequestLoader;
  schemas: Schemas;
  search: Search;
}

/**
 * Resolved public contract of a route: its layouts' params/query merged with
 * its own (child overrides parent, as `mergeRouteSchemas()` does at runtime),
 * plus the navigation input side of the resolved query.
 */
interface RouteContract {
  params: unknown;
  query: unknown;
  search: unknown;
}

interface EmptyContract {
  params: NoFields;
  query: NoFields;
  search: NoFields;
}

type ContractOf<Route> = Route extends { readonly [routeContractBrand]?: infer Contract }
  ? NonNullable<Contract> extends RouteContract
    ? NonNullable<Contract>
    : EmptyContract
  : EmptyContract;

type Flatten<Value> = { [Key in keyof Value]: Value[Key] };

type MergeSchemaValues<Parent, Child> = keyof Child extends never
  ? Parent
  : keyof Parent extends never
    ? Child
    : Flatten<Omit<Parent, keyof Child> & Child>;

type ResolvedConfig<
  Parent extends RouteContract,
  ParamsSchema extends FurinSchema | undefined,
  QuerySchema extends FurinSchema | undefined,
> = ConfigFor<
  MergeSchemaValues<Parent["params"], ParamsOf<ParamsSchema>>,
  MergeSchemaValues<Parent["query"], ParamsOf<QuerySchema>>
>;

type ConfiguredRoute<
  Parent extends RouteContract,
  ParentData extends LoaderData,
  ParamsSchema extends FurinSchema | undefined,
  QuerySchema extends FurinSchema | undefined,
  Schemas extends RouteSchemas | undefined,
  Mode extends RenderingMode,
> = ConfiguredStage<
  InitialState<
    MergeSchemaValues<Parent["params"], ParamsOf<ParamsSchema>>,
    MergeSchemaValues<Parent["query"], ParamsOf<QuerySchema>>,
    MergeSchemaValues<Parent["search"], SearchInputOf<QuerySchema>>,
    Schemas,
    ParentData,
    Parent["params"],
    Mode,
    RouteKind
  >
>;

type RouteKind = "layout" | "page";

type FileRouteId = [keyof FileRoutes] extends [never] ? string : keyof FileRoutes & string;

/** Before the first typegen any id is accepted, with no parent and no path params. */
type FileRouteOf<Id extends string> = Id extends keyof FileRoutes
  ? FileRoutes[Id]
  : { kind: RouteKind; parent: undefined; pathParams: NoFields };

type FileRouteKind<Entry> = Entry extends { kind: infer Kind extends RouteKind } ? Kind : RouteKind;
type FileRouteParent<Entry> = Entry extends { parent: infer Parent } ? Parent : undefined;

/**
 * Contract a keyed route inherits: its path params as strings, refined by the
 * types its layouts declare, plus the parent layout's query.
 */
interface FileRouteContract<Entry> {
  params: MergeSchemaValues<
    Entry extends { pathParams: infer PathParams } ? PathParams : NoFields,
    ContractOf<FileRouteParent<Entry>>["params"]
  >;
  query: ContractOf<FileRouteParent<Entry>>["query"];
  search: ContractOf<FileRouteParent<Entry>>["search"];
}

type FileConfiguredRoute<
  Entry,
  ParamsSchema extends FurinSchema | undefined,
  QuerySchema extends FurinSchema | undefined,
  Schemas extends RouteSchemas | undefined,
  Mode extends RenderingMode,
> = ConfiguredStage<
  InitialState<
    MergeSchemaValues<FileRouteContract<Entry>["params"], ParamsOf<ParamsSchema>>,
    MergeSchemaValues<FileRouteContract<Entry>["query"], ParamsOf<QuerySchema>>,
    MergeSchemaValues<FileRouteContract<Entry>["search"], SearchInputOf<QuerySchema>>,
    Schemas,
    DataOfRoute<FileRouteParent<Entry>>,
    ContractOf<FileRouteParent<Entry>>["params"],
    Mode,
    FileRouteKind<Entry>
  >
>;

/** `staleTime` keeps layout data: a page reloads on every navigation. */
interface NoStaleTimeOption {
  staleTime?: FurinTypeError<"staleTime belongs to layouts: a page reloads on every navigation">;
}

type KindConfigOption<Kind extends RouteKind> = [Kind] extends ["page"]
  ? NoStaleTimeOption
  : unknown;

/** Keyed routes take their parent layout from the pages tree. */
interface NoLayoutOption {
  layout?: FurinTypeError<"defineRoute(id) reads the parent layout from the pages tree: remove layout">;
}

/**
 * A layout loader field named like a request context key would be shadowed
 * by the context value in its children's SSR loaders.
 */
type RequestContextValues = RegisteredRequestContext<Register> & { log: RequestLogger };

/** Layout fields a child SSR loader would read from the context instead, with a value they cannot hold. */
type ShadowingFields<Data> = {
  [Key in Extract<keyof Data, RequestContextKey>]: Data[Key] extends RequestContextValues[Key]
    ? never
    : Key;
}[Extract<keyof Data, RequestContextKey>];

type LayoutDataCheck<State extends ChainState, ValidComponent> = [
  ShadowingFields<State["data"]>,
] extends [never]
  ? ValidComponent
  : FurinTypeError<`layout loader field "${ShadowingFields<State["data"]> & string}" is a request context key that child SSR loaders read from the context: rename it`>;

/** A terminal the route file's kind does not allow becomes a compile error. */
type KindCheck<
  State extends ChainState,
  Terminal extends RouteKind,
  ValidComponent,
> = Terminal extends State["kind"]
  ? ValidComponent
  : FurinTypeError<
      Terminal extends "page"
        ? "this route file is a layout: finish it with layout()"
        : "this route file is a page: finish it with page()"
    >;

interface ChainRuntime {
  errorComponent: ErrorComponent | undefined;
  head: unknown;
  loader: unknown;
  metadata: RouteMetadata;
  notFoundComponent: NotFoundComponent | undefined;
  paramsSchema: FurinSchema | undefined;
  pending: RoutePending | undefined;
  querySchema: FurinSchema | undefined;
  requestLoader: unknown;
}

// Named stages keep compile errors readable, e.g. "Property 'staticParams'
// does not exist on type 'SsrRouteStage<...>'".

/** `.error()` / `.notFound()` / `.pending()` keep the stage they are called on. */
type BoundaryMethods = "error" | "notFound" | "pending";

interface BoundaryStage<Stage> {
  error: (component: ErrorComponent) => Stage;
  notFound: (component: NotFoundComponent) => Stage;
  pending: (component: PendingComponent, options?: PendingOptions) => Stage;
}

/** SSR routes render per request: `staticParams()` needs mode `ssg` or `isr`. */
interface SsrRouteStage<State extends ChainState>
  extends Omit<RouteChain<State>, "staticParams" | BoundaryMethods>,
    BoundaryStage<SsrRouteStage<State>> {}

/** `staticParams()` must come first and only once, before `requestLoader()`. */
interface StaticParamsClosedStage<State extends ChainState>
  extends Omit<RouteChain<State>, "staticParams" | BoundaryMethods>,
    BoundaryStage<StaticParamsClosedStage<State>> {}

/** After `loader()`: attach `head()` or finish with `page()`/`layout()`. */
interface LoadedRouteStage<State extends ChainState>
  extends Pick<RouteChain<State>, "head" | "layout" | "page">,
    BoundaryStage<LoadedRouteStage<State>> {}

/** After `head()`: finish with `page()` or `layout()`, as the route file's kind allows. */
interface HeadedRouteStage<State extends ChainState>
  extends Pick<RouteChain<State>, "layout" | "page">,
    BoundaryStage<HeadedRouteStage<State>> {}

type ConfiguredStage<State extends ChainState> = State["mode"] extends infer Mode
  ? Mode extends "ssr"
    ? SsrRouteStage<State>
    : RouteChain<State>
  : never;

type ElysiaOfSchemas<Schemas> = Schemas extends {
  params: infer ParamsSchema extends FurinSchema;
  query: infer QuerySchema extends FurinSchema | undefined;
}
  ? ReturnType<typeof registerSchema<ParamsSchema, QuerySchema>>
  : Schemas extends { query: infer QuerySchema extends FurinSchema }
    ? ReturnType<typeof registerQuery<QuerySchema>>
    : ReturnType<typeof registerPlain>;

type RouteTerminal<State extends ChainState> = {
  __type: "FURIN_ROUTE";
  errorComponent: ErrorComponent | undefined;
  notFoundComponent: NotFoundComponent | undefined;
  pending: RoutePending | undefined;
  head:
    | Head<State["params"], State["query"], State["parentData"], State["data"], State["mode"]>
    | undefined;
  mode: State["mode"];
  readonly [inheritedDataBrand]?: State["parentData"];
  readonly [loaderDataBrand]?: RenderLoaderData<State["parentData"], State["data"]>;
  readonly [routeContractBrand]?: {
    params: State["params"];
    query: State["query"];
    search: State["search"];
  };
  remountDeps: RouteMetadata["remountDeps"];
  staleTime: number | undefined;
  requestLoader: RequestLoader<State["params"], State["query"], State["requestData"]> | undefined;
  expire: number | undefined;
  revalidate: number | undefined;
  staticParams: RouteMetadata["staticParams"];
  tags: readonly string[] | undefined;
} & (State["loaded"] extends true
  ? {
      loader: Loader<
        State["params"],
        State["query"],
        State["parentData"],
        State["data"],
        State["mode"]
      >;
    }
  : NoFields) &
  (State["schemas"] extends RouteSchemas ? { schemas: State["schemas"] } : NoFields);

type PageComponentOf<State extends ChainState> = Component<
  State["params"],
  State["query"],
  State["parentData"],
  State["data"],
  State["requestData"]
>;

type LayoutComponentOf<State extends ChainState> = LayoutComponent<
  State["params"],
  State["query"],
  State["parentData"],
  State["data"],
  State["requestData"]
>;

type PageTerminal<State extends ChainState> = RouteTerminal<State> & {
  component: PageComponentOf<State>;
  elysia: ElysiaOfSchemas<State["schemas"]>;
  page: PageComponentOf<State>;
};

type LayoutTerminal<State extends ChainState> = RouteTerminal<State> & {
  component: LayoutComponentOf<State>;
  elysia: ReturnType<typeof registerLayout>;
  layout: LayoutComponentOf<State>;
};

function registerPage(
  route: FurinRouteKey,
  paramsSchema: FurinSchema | undefined,
  querySchema: FurinSchema | undefined
): unknown {
  if (paramsSchema !== undefined) {
    return registerSchema(route, paramsSchema, querySchema);
  }
  return querySchema === undefined ? registerPlain(route) : registerQuery(route, querySchema);
}

function schemaFields(paramsSchema: FurinSchema | undefined, querySchema: FurinSchema | undefined) {
  if (paramsSchema !== undefined) {
    return { schemas: { params: paramsSchema, query: querySchema } };
  }
  return querySchema === undefined ? {} : { schemas: { query: querySchema } };
}

function terminalFields(runtime: ChainRuntime) {
  const {
    errorComponent,
    head,
    loader,
    metadata,
    notFoundComponent,
    paramsSchema,
    pending,
    querySchema,
    requestLoader,
  } = runtime;
  return {
    __type: "FURIN_ROUTE" as const,
    errorComponent,
    notFoundComponent,
    pending,
    mode: metadata.mode,
    expire: metadata.expire,
    revalidate: metadata.revalidate,
    remountDeps: metadata.remountDeps,
    staleTime: metadata.staleTime,
    staticParams: metadata.staticParams,
    dynamicParams: metadata.dynamicParams,
    tags: metadata.tags,
    head,
    ...(loader === undefined ? {} : { loader }),
    requestLoader,
    ...schemaFields(paramsSchema, querySchema),
  };
}

class RouteChain<State extends ChainState> {
  protected readonly runtime: ChainRuntime;

  constructor(runtime: ChainRuntime) {
    this.runtime = runtime;
  }

  /**
   * TanStack style: renders in place of this route (in its parent's outlet)
   * when it or a route below it fails, as `errorComponent` does.
   */
  error(component: ErrorComponent): this {
    return new RouteChain<State>({ ...this.runtime, errorComponent: component }) as this;
  }

  /** TanStack style: renders when this route or one below it calls `notFound()`. */
  notFound(component: NotFoundComponent): this {
    return new RouteChain<State>({ ...this.runtime, notFoundComponent: component }) as this;
  }

  /**
   * TanStack style: renders in place of this route (in its parent's outlet)
   * while a client navigation into it outlasts `options.ms`, as `pendingComponent` does.
   */
  pending(component: PendingComponent, options?: PendingOptions): this {
    return new RouteChain<State>({
      ...this.runtime,
      pending: { component, minMs: options?.minMs, ms: options?.ms },
    }) as this;
  }

  requestLoader<Data extends RequestLoaderData>(
    requestLoader: RequestLoader<State["params"], State["query"], Data>
  ): StaticParamsClosedStage<WithState<State, { requestData: Data }>> {
    return new RouteChain<WithState<State, { requestData: Data }>>({
      ...this.runtime,
      requestLoader,
    });
  }

  staticParams(
    staticParams: StaticParams<State["params"], State["parentParams"], State["parentData"]>
  ): StaticParamsClosedStage<State> {
    const { metadata, requestLoader } = this.runtime;
    return new RouteChain<State>({
      ...this.runtime,
      metadata: withStaticParams(metadata, staticParams, requestLoader !== undefined),
    });
  }

  loader<Data extends PublicLoaderData>(
    loader: Loader<State["params"], State["query"], State["parentData"], Data, State["mode"]>
  ): LoadedRouteStage<WithState<State, { data: Data; loaded: true }>> {
    return new RouteChain<WithState<State, { data: Data; loaded: true }>>({
      ...this.runtime,
      loader,
    });
  }

  /**
   * TanStack style: document head metadata of this segment, merged with its
   * ancestors' (the deepest segment wins a shared title, meta key or singleton link).
   */
  head(
    head: Head<State["params"], State["query"], State["parentData"], State["data"], State["mode"]>
  ): HeadedRouteStage<State> {
    return new RouteChain<State>({ ...this.runtime, head });
  }

  page(
    component: KindCheck<
      State,
      "page",
      PageRequestLoaderCheck<State["mode"], State["requestData"], PageComponentOf<State>>
    >
  ): PageTerminal<State> {
    const { metadata, paramsSchema, querySchema, requestLoader } = this.runtime;
    assertPageRequestLoaderMode(metadata, requestLoader);
    assertDynamicParams(metadata, "page");
    if (metadata.staleTime !== undefined) {
      throw new TypeError(
        "[furin] staleTime belongs to layouts: a page reloads on every navigation."
      );
    }
    const terminal = {
      ...terminalFields(this.runtime),
      component,
      elysia: undefined as unknown,
      page: component,
    };
    terminal.elysia = registerPage(terminal, paramsSchema, querySchema);
    return terminal as unknown as PageTerminal<State>;
  }

  layout(
    component: KindCheck<State, "layout", LayoutDataCheck<State, LayoutComponentOf<State>>>
  ): LayoutTerminal<State> {
    const { metadata, paramsSchema, querySchema } = this.runtime;
    assertDynamicParams(metadata, "layout");
    return {
      ...terminalFields(this.runtime),
      component,
      elysia: registerLayout(paramsSchema, querySchema),
      layout: component,
    } as unknown as LayoutTerminal<State>;
  }
}

interface ConfigOptions {
  params?: FurinSchema | undefined;
  query?: FurinSchema | undefined;
}

function configure(options: RouteMetadata & ConfigOptions): unknown {
  assertStaticParamsOutsideConfig(options);
  assertLayoutStaleTime(options);
  assertExpire(options);
  return new RouteChain({
    errorComponent: undefined,
    head: undefined,
    loader: undefined,
    metadata: options,
    notFoundComponent: undefined,
    paramsSchema: options.params,
    pending: undefined,
    querySchema: options.query,
    requestLoader: undefined,
  });
}

/**
 * Stage for the root layout — the document shell has no layout above it, so
 * `config()` requires only `mode` (the TanStack `createRootRoute` analogue).
 */
class UnconfiguredRootRoute {
  config<QuerySchema extends FurinSchema, Mode extends RenderingMode>(
    options: ResolvedConfig<EmptyContract, undefined, QuerySchema> & {
      mode: Mode;
      params?: undefined;
      query: QuerySchema;
    }
  ): ConfiguredRoute<EmptyContract, NoFields, undefined, QuerySchema, { query: QuerySchema }, Mode>;
  config<
    ParamsSchema extends FurinSchema,
    QuerySchema extends FurinSchema,
    Mode extends RenderingMode,
  >(
    options: ResolvedConfig<EmptyContract, ParamsSchema, QuerySchema> & {
      mode: Mode;
      params: ParamsSchema;
      query: QuerySchema;
    }
  ): ConfiguredRoute<
    EmptyContract,
    NoFields,
    ParamsSchema,
    QuerySchema,
    { params: ParamsSchema; query: QuerySchema },
    Mode
  >;
  config<ParamsSchema extends FurinSchema, Mode extends RenderingMode>(
    options: ResolvedConfig<EmptyContract, ParamsSchema, undefined> & {
      mode: Mode;
      params: ParamsSchema;
      query?: undefined;
    }
  ): ConfiguredRoute<
    EmptyContract,
    NoFields,
    ParamsSchema,
    undefined,
    { params: ParamsSchema; query: undefined },
    Mode
  >;
  config<Mode extends RenderingMode>(
    options: ResolvedConfig<EmptyContract, undefined, undefined> & {
      mode: Mode;
      params?: undefined;
      query?: undefined;
    }
  ): ConfiguredRoute<EmptyContract, NoFields, undefined, undefined, undefined, Mode>;
  config(options: RouteMetadata & ConfigOptions): unknown {
    return configure(options);
  }
}

/**
 * First stage of the builder, `defineRoute("/board/$boardId/")`: `config()` is
 * MANDATORY and declares at least `mode`. The generated `FileRoutes` entry
 * supplies the parent layout, the path params and the terminal (`layout()` for
 * layout files, `page()` otherwise), so `config()` takes no `layout` and
 * `params` only refines the path params.
 */
class UnconfiguredFileRoute<Entry> {
  config<QuerySchema extends FurinSchema, Mode extends RenderingMode>(
    options: ResolvedConfig<FileRouteContract<Entry>, undefined, QuerySchema> &
      NoLayoutOption &
      KindConfigOption<FileRouteKind<Entry>> & {
        mode: Mode;
        params?: undefined;
        query: QuerySchema;
      }
  ): FileConfiguredRoute<Entry, undefined, QuerySchema, { query: QuerySchema }, Mode>;
  config<
    ParamsSchema extends FurinSchema,
    QuerySchema extends FurinSchema,
    Mode extends RenderingMode,
  >(
    options: ResolvedConfig<FileRouteContract<Entry>, ParamsSchema, QuerySchema> &
      NoLayoutOption &
      KindConfigOption<FileRouteKind<Entry>> & {
        mode: Mode;
        params: ParamsSchema;
        query: QuerySchema;
      }
  ): FileConfiguredRoute<
    Entry,
    ParamsSchema,
    QuerySchema,
    { params: ParamsSchema; query: QuerySchema },
    Mode
  >;
  config<ParamsSchema extends FurinSchema, Mode extends RenderingMode>(
    options: ResolvedConfig<FileRouteContract<Entry>, ParamsSchema, undefined> &
      NoLayoutOption &
      KindConfigOption<FileRouteKind<Entry>> & {
        mode: Mode;
        params: ParamsSchema;
        query?: undefined;
      }
  ): FileConfiguredRoute<
    Entry,
    ParamsSchema,
    undefined,
    { params: ParamsSchema; query: undefined },
    Mode
  >;
  config<Mode extends RenderingMode>(
    options: ResolvedConfig<FileRouteContract<Entry>, undefined, undefined> &
      NoLayoutOption &
      KindConfigOption<FileRouteKind<Entry>> & {
        mode: Mode;
        params?: undefined;
        query?: undefined;
      }
  ): FileConfiguredRoute<Entry, undefined, undefined, undefined, Mode>;
  config(options: RouteMetadata & ConfigOptions): unknown {
    return configure(options);
  }
}

/**
 * `defineRoute(id)` keys the route by its TanStack Start id (the app's
 * prefix, then `/board/$boardId/` for an index, `/board` for a layout, in
 * both routing styles) and reads its parent from the generated `FileRoutes`.
 * The id is type-only: the runtime chain comes from the pages tree.
 */
export function defineRoute<Id extends FileRouteId>(
  _id: Id
): UnconfiguredFileRoute<FileRouteOf<Id>> {
  return new UnconfiguredFileRoute();
}

export function defineRootRoute(): UnconfiguredRootRoute {
  return new UnconfiguredRootRoute();
}

/** Resolved contract (inherited + own params/query, search input) of a route terminal. */
export type RouteContractOf<Route> = Route extends {
  readonly [routeContractBrand]?: infer Contract;
}
  ? NonNullable<Contract> extends RouteContract
    ? NonNullable<Contract>
    : never
  : never;

export type RouteParams<Route> = RouteContractOf<Route>["params"];

export type RouteLoaderData<Route> = Route extends {
  readonly [loaderDataBrand]?: infer Data;
}
  ? NonNullable<Data>
  : Route extends { loader: (...args: never[]) => infer Data }
    ? Awaited<Data>
    : never;
