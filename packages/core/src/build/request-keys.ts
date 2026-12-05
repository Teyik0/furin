import type { Type } from "typescript/unstable/async";
import type { ResolvedRoute } from "../server/router/types.ts";

type TypeScriptApi = typeof import("typescript/unstable/async");
type LoaderProperty = "loader" | "requestLoader";

/** How the checker names a member keyed by a unique symbol. */
const SYMBOL_MEMBER_PREFIX = "__@";

/** TypeScript is an optional peer: `undefined` when the app does not install it. */
async function loadTypeScript(): Promise<TypeScriptApi | undefined> {
  try {
    return await import("typescript/unstable/async");
  } catch {
    return;
  }
}

/**
 * Field names each route module's `property` loader returns, from its
 * declared return type: `null` when that type has no finite key set.
 */
async function inferLoaderKeys(
  { API, SignatureKind, SymbolFlags, TypeFlags }: TypeScriptApi,
  paths: readonly string[],
  property: LoaderProperty
): Promise<Map<string, string[] | null>> {
  const keys = new Map<string, string[] | null>();
  const api = new API({ cwd: process.cwd() });
  try {
    const snapshot = await api.updateSnapshot({ openFiles: [...paths] });
    for (const path of paths) {
      const project = await snapshot.getDefaultProjectForFile(path);
      const file = await project?.program.getSourceFile(path);
      if (!project || !file) {
        throw new Error(`[furin] Could not analyze ${property} in ${path}.`);
      }
      const checker = project.checker;
      const module = await checker.getSymbolAtLocation(file);
      const exported = module && (await checker.getMemberInModuleExports(module, "route"));
      if (!exported) {
        throw new Error(`[furin] Could not find exported route in ${path}.`);
      }
      const routeSymbol =
        exported.flags & SymbolFlags.Alias ? await checker.getAliasedSymbol(exported) : exported;
      const routeType = await checker.getTypeOfSymbol(routeSymbol);
      const loader = routeType && (await checker.getPropertyOfType(routeType, property));
      const loaderType = loader && (await checker.getTypeOfSymbol(loader));
      const functionType = loaderType && (await checker.getNonNullableType(loaderType));
      const signature = functionType &&
        (await checker.getSignaturesOfType(functionType, SignatureKind.Call))[0];
      const returned = signature && (await checker.getReturnTypeOfSignature(signature));
      if (!returned) {
        throw new Error(`[furin] Could not infer ${property} return type in ${path}.`);
      }
      const resultKeys = new Set<string>();
      const collect = async (type: Type): Promise<boolean> => {
        if (type.flags & (TypeFlags.Any | TypeFlags.Unknown)) {
          return false;
        }
        if (type.isUnionType() || type.isIntersectionType()) {
          for (const member of await type.getTypes()) {
            if (!(await collect(member))) {
              return false;
            }
          }
          return true;
        }
        const symbol = await type.getSymbol();
        if (symbol?.name === "Promise" && type.isTypeReference()) {
          const [resolved] = await checker.getTypeArguments(type);
          if (resolved) {
            return collect(resolved);
          }
        }
        if (!type.isObjectType() || (await checker.getIndexInfosOfType(type)).length > 0) {
          return false;
        }
        for (const field of await checker.getPropertiesOfType(type)) {
          // Symbol-keyed members (such as the defer() brand) are not fields.
          if (!field.name.startsWith(SYMBOL_MEMBER_PREFIX)) {
            resultKeys.add(field.name);
          }
        }
        return true;
      };
      keys.set(path, (await collect(returned)) ? [...resultKeys].sort() : null);
    }
    return keys;
  } finally {
    await api.close();
  }
}

/** Resolve finite requestLoader fields before PPR renders its public shell. */
export async function extractRequestLoaderKeys(paths: readonly string[]): Promise<Map<string, string[]>> {
  const keys = new Map<string, string[]>();
  if (paths.length === 0) {
    return keys;
  }
  const typescript = await loadTypeScript();
  if (!typescript) {
    throw new Error(
      "[furin] requestLoader needs TypeScript to infer its field names. Install it with `bun add -d typescript@^7.0.2`."
    );
  }
  for (const [path, fields] of await inferLoaderKeys(typescript, paths, "requestLoader")) {
    if (fields === null) {
      throw new Error(`[furin] requestLoader in ${path} must return a typed object with finite keys.`);
    }
    keys.set(path, fields);
  }
  return keys;
}

/**
 * Public field names each layout loader may return; `null` when unknown. Empty
 * without TypeScript installed: every ancestor then stays a possible producer.
 */
export async function extractLoaderKeys(
  paths: readonly string[]
): Promise<Map<string, string[] | null>> {
  const typescript = paths.length > 0 ? await loadTypeScript() : undefined;
  return typescript ? inferLoaderKeys(typescript, paths, "loader") : new Map();
}

/**
 * Production builds only: records the fields each layout loader may return so
 * a parent field waits only for its possible producers. Development keeps
 * every ancestor a possible producer, since route modules change under HMR.
 */
export async function annotateLoaderKeys(routes: readonly ResolvedRoute[]): Promise<void> {
  const paths = new Set<string>();
  for (const route of routes) {
    const loaders = route.routeChain.filter((entry) => entry.loader);
    // A single producer is awaited either way.
    if (loaders.length > 1) {
      for (const entry of loaders) {
        paths.add(entry.sourcePath ?? route.path);
      }
    }
  }
  const byPath = await extractLoaderKeys([...paths]);
  for (const route of routes) {
    if (route.routeChain.some((entry) => byPath.has(entry.sourcePath ?? route.path))) {
      route.loaderKeysByLoader = route.routeChain.map((entry) =>
        entry.loader ? (byPath.get(entry.sourcePath ?? route.path) ?? null) : []
      );
    }
  }
}

export async function annotateRequestLoaderKeys(routes: readonly ResolvedRoute[]): Promise<void> {
  const paths = new Set<string>();
  for (const route of routes) {
    for (const entry of route.routeChain) {
      if (entry.requestLoader) {
        paths.add(entry.sourcePath ?? route.path);
      }
    }
  }
  const byPath = await extractRequestLoaderKeys([...paths]);
  for (const route of routes) {
    const keys = new Set<string>();
    route.requestKeysByLoader = route.routeChain.map((entry) => {
      const own = entry.requestLoader ? byPath.get(entry.sourcePath ?? route.path) ?? [] : [];
      for (const key of own) {
        keys.add(key);
      }
      return own;
    });
    route.requestKeys = [...keys].sort();
  }
}
