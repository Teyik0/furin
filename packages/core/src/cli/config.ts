import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { t, Validator } from "elysia";
import type { TSchema } from "typebox";
import {
  BUILD_TARGETS,
  configSchema,
  type FurinConfig,
  type FurinPlugin,
  type FurinTarget,
  PLUGIN_PHASES,
} from "../config.ts";

const compiledConfigSchema = Validator.create(configSchema);

// `plugins` and `targets` are validated separately: TypeBox cannot describe functions.
const configKeysSchema = t.Object({
  ...configSchema.properties,
  plugins: t.Any(),
  targets: t.Any(),
});
const MAX_SUGGESTION_DISTANCE = 2;

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (const [leftIndex, leftChar] of [...left].entries()) {
    const current = [leftIndex + 1];
    for (const [rightIndex, rightChar] of [...right].entries()) {
      current.push(
        Math.min(
          (previous[rightIndex + 1] ?? 0) + 1,
          (current[rightIndex] ?? 0) + 1,
          (previous[rightIndex] ?? 0) + (leftChar === rightChar ? 0 : 1)
        )
      );
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

function closestKey(key: string, validKeys: string[]): string | undefined {
  let best: { distance: number; key: string } | undefined;
  for (const candidate of validKeys) {
    const distance = editDistance(key.toLowerCase(), candidate.toLowerCase());
    if (distance <= MAX_SUGGESTION_DISTANCE && (best === undefined || distance < best.distance)) {
      best = { distance, key: candidate };
    }
  }
  return best?.key;
}

/** The object form of a field that also accepts a shorthand, such as `bun.compile`. */
function objectForm(schema: TSchema): TSchema {
  return t.IsUnion(schema)
    ? (schema.anyOf.find((variant) => t.IsObject(variant)) ?? schema)
    : schema;
}

/** Returns a message for the first key that the config schema does not declare. */
function findUnknownKey(value: unknown, schema: TSchema, path: string): string | undefined {
  if (Array.isArray(value)) {
    if (!t.IsArray(schema)) {
      return;
    }
    for (const [index, item] of value.entries()) {
      const message = findUnknownKey(item, schema.items, `${path}/${index}`);
      if (message !== undefined) {
        return message;
      }
    }
    return;
  }
  if (!t.IsObject(schema) || typeof value !== "object" || value === null) {
    return;
  }
  // Open objects such as `desktop` are validated by the integration that owns them.
  if ("additionalProperties" in schema && schema.additionalProperties === true) {
    return;
  }
  const { properties } = schema;
  const validKeys = Object.keys(properties);
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}/${key}`;
    const childSchema = properties[key];
    if (childSchema === undefined) {
      const suggestion = closestKey(key, validKeys);
      const hint =
        suggestion === undefined
          ? `Valid keys: ${validKeys.join(", ")}`
          : `Did you mean "${suggestion}"?`;
      return `unknown key "${key}" (path: ${childPath}). ${hint}`;
    }
    const message = findUnknownKey(child, objectForm(childSchema), childPath);
    if (message !== undefined) {
      return message;
    }
  }
}

function isBunPlugin(value: unknown): value is Bun.BunPlugin {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    "setup" in value &&
    typeof value.setup === "function"
  );
}

/** Returns a message for the first plugin that is not a Bun plugin or names an unknown phase. */
function findInvalidPlugin(plugins: readonly unknown[]): string | undefined {
  for (const [index, plugin] of plugins.entries()) {
    if (!isBunPlugin(plugin)) {
      return `plugins[${index}] must be a Bun plugin object: { name: string, setup(build) {} }`;
    }
    const { phases }: FurinPlugin = plugin;
    if (
      phases !== undefined &&
      !(
        Array.isArray(phases) &&
        phases.every((phase) => (PLUGIN_PHASES as readonly unknown[]).includes(phase))
      )
    ) {
      return `plugins[${index}].phases must only contain ${PLUGIN_PHASES.join(", ")}`;
    }
  }
}

function isFurinTarget(value: unknown): value is FurinTarget {
  if (typeof value === "string") {
    return (BUILD_TARGETS as readonly string[]).includes(value);
  }
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    "capabilities" in value &&
    typeof value.capabilities === "object" &&
    "runtimeModule" in value &&
    typeof value.runtimeModule === "string" &&
    "onBuildComplete" in value &&
    typeof value.onBuildComplete === "function"
  );
}

const DEFAULT_CONFIG_FILENAMES = [
  "furin.config.ts",
  "furin.config.js",
  "furin.config.mjs",
] as const;

interface ResolvedCliConfig extends FurinConfig {
  configPath: string | null;
  /**
   * Only set when the config file declares one — leaving it undefined lets
   * buildApp fall back to the `furin({ pagesDir, prefix })` calls made by
   * evaluating the server entry (multi-instance detection).
   */
  pagesDir?: string;
  plugins?: FurinPlugin[];
  rootDir: string;
}

export async function loadCliConfig(
  cwd: string,
  explicitConfigPath?: string
): Promise<ResolvedCliConfig> {
  const rootDir = resolve(cwd);
  const configPath = explicitConfigPath
    ? resolve(rootDir, explicitConfigPath)
    : DEFAULT_CONFIG_FILENAMES.map((filename) => resolve(rootDir, filename)).find((path) =>
        existsSync(path)
      );

  if (!configPath) {
    return {
      configPath: null,
      rootDir,
    };
  }

  const imported = await import(pathToFileURL(configPath).href);
  const rawConfig: FurinConfig = imported.default ?? imported;

  // Extract plugins and targets before TypeBox validation: functions cannot be JSON-schema validated
  const { plugins, targets, ...configToValidate } = rawConfig;

  if (plugins !== undefined && !Array.isArray(plugins)) {
    throw new Error(
      `[furin] Invalid config at ${configPath}: "plugins" must be an array of BunPlugin objects`
    );
  }

  const unknownKey = findUnknownKey(rawConfig, configKeysSchema, "");
  if (unknownKey !== undefined) {
    throw new Error(`[furin] Invalid config at ${configPath}: ${unknownKey}`);
  }

  const invalidPlugin = findInvalidPlugin(plugins ?? []);
  if (invalidPlugin !== undefined) {
    throw new Error(`[furin] Invalid config at ${configPath}: ${invalidPlugin}`);
  }

  if (targets !== undefined && !Array.isArray(targets)) {
    throw new Error(`[furin] Invalid config at ${configPath}: "targets" must be an array`);
  }
  const invalidTargetIndex = (targets ?? []).findIndex((target: unknown) => !isFurinTarget(target));
  if (invalidTargetIndex !== -1) {
    throw new Error(
      `[furin] Invalid config at ${configPath}: targets[${invalidTargetIndex}] must be one of ${BUILD_TARGETS.join(", ")}, or a deployment adapter object`
    );
  }

  if (!compiledConfigSchema.Check(configToValidate)) {
    const errors = [...compiledConfigSchema.Errors(configToValidate)];
    // A union reports every form it rejects: its missing key says more than "must be string".
    const error = errors.find(({ keyword }) => keyword === "required") ?? errors[0];
    throw new Error(
      `[furin] Invalid config at ${configPath}: ${error?.message ?? "unknown error"} (path: ${error?.instancePath ?? "/"})`
    );
  }

  if (configToValidate.pagesDir !== undefined && configToValidate.style === undefined) {
    throw new Error(
      `[furin] Invalid config at ${configPath}: pagesDir needs its file-routing style: add style: "nextjs" or "tanstack".`
    );
  }

  const resolvedRootDir = resolve(rootDir, configToValidate.rootDir ?? ".");
  return {
    ...configToValidate,
    configPath,
    pagesDir: configToValidate.pagesDir
      ? resolve(resolvedRootDir, configToValidate.pagesDir)
      : undefined,
    plugins,
    rootDir: resolvedRootDir,
    targets,
  };
}
