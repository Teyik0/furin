import type { RuntimeRoute } from "../../client/internal/runtime-types.ts";
import { type FurinSchema, isTypeBoxObjectSchema } from "../../shared/elysia-contract.ts";

interface SchemaObject {
  [key: string]: unknown;
}

/**
 * A page redeclares every path param of its URL. A layout that declares one
 * too must declare it the same way: production keeps the layout's value,
 * development and the route types the page's.
 */
export function assertLayoutParamsMatch(routeChain: RuntimeRoute[], path: string): void {
  const page = routeChain.at(-1)?.params;
  if (!isTypeBoxObjectSchema(page)) {
    return;
  }
  const pageProperties = page.properties as SchemaObject;
  for (const layout of routeChain.slice(0, -1)) {
    if (!isTypeBoxObjectSchema(layout.params)) {
      continue;
    }
    for (const [name, schema] of Object.entries(layout.params.properties as SchemaObject)) {
      if (name in pageProperties && !Bun.deepEquals(schema, pageProperties[name])) {
        throw new Error(
          `[furin] ${path}: the params schema declares ${JSON.stringify(name)} differently from ${layout.sourcePath ?? "its layout"}. Declare it with the layout's schema.`
        );
      }
    }
  }
}

const TOBJECT_STRUCTURAL_KEYS = new Set(["type", "properties", "required"]);
const TYPEBOX_OPTIONAL = Symbol.for("TypeBox.Optional");
interface MergedSchema {
  schema: FurinSchema | undefined;
  sources: unknown[];
}

/** A chain's merged schemas, kept while every source schema stays the same. */
const mergedSchemas = {
  params: new WeakMap<RuntimeRoute[], MergedSchema>(),
  query: new WeakMap<RuntimeRoute[], MergedSchema>(),
};

/**
 * Merges the `key` schemas of a route chain root to leaf (the child wins).
 * A chain is merged once while its schemas stay the same, so the result
 * keeps its identity across requests (and Elysia's per-schema caches hit).
 */
export function mergeRouteSchemas(
  routeChain: RuntimeRoute[],
  key: "params" | "query"
): FurinSchema | undefined {
  const sources = routeChain.map((route) => route[key]);
  const cached = mergedSchemas[key].get(routeChain);
  if (
    cached?.sources.every((source, index) => source === sources[index]) &&
    cached.sources.length === sources.length
  ) {
    return cached.schema;
  }
  const schema = mergeSchemas(sources, key);
  mergedSchemas[key].set(routeChain, { schema, sources });
  return schema;
}

function mergeSchemas(sources: unknown[], key: "params" | "query"): FurinSchema | undefined {
  const schemas = sources.flatMap((source) => (source ? [source as SchemaObject] : []));

  if (schemas.length === 0) {
    return;
  }
  if (schemas.length === 1) {
    return schemas[0] as FurinSchema;
  }
  if (schemas.some((schema) => !isTypeBoxObjectSchema(schema))) {
    throw new Error(
      `[furin] Merging ${key} schemas across the route chain requires TypeBox object schemas. Use TypeBox for parent/child ${key}, or define ${key} only on leaf routes.`
    );
  }

  const properties = Object.assign(
    {},
    ...schemas.map((schema) => schema.properties as SchemaObject)
  );
  const options = Object.assign(
    {},
    ...schemas.map((schema) =>
      Object.fromEntries(
        Object.entries(schema).filter(([name]) => !TOBJECT_STRUCTURAL_KEYS.has(name))
      )
    )
  );

  // Match t.Object's schema shape without importing TypeBox into schema-free bundles.
  const required = Object.keys(properties).filter((name) => {
    const property = properties[name] as SchemaObject & { [symbolName: symbol]: unknown };
    return !(property["~optional"] || property[TYPEBOX_OPTIONAL]);
  });
  return Object.defineProperty({ ...options, properties, required, type: "object" }, "~kind", {
    value: "Object",
  }) as FurinSchema;
}
