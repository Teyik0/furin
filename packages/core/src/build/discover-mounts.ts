import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Node } from "yuku-parser";
import { frameworkSourceModule } from "../adapter/runtime-build.ts";
import { DEFAULT_PAGES_DIRS, type RouteI18n } from "../plugin/route-manifest.ts";
import { importedName, localName, unwrapped } from "../plugin/module-bindings.ts";
import { normalizePrefix } from "../server/instance.ts";
import { detectLangFromPath } from "../server/lang-detect.ts";
import type { FurinRegistration } from "../server/registrations.ts";
import { parseSource } from "../shared/parser.ts";
import { walkAST } from "../shared/utils/ast-walk.ts";
import { toPosixPath } from "./shared.ts";

const DISCOVERY_PROCESS = frameworkSourceModule("build/discover-mounts-process.ts");

function isImportMetaDir(node: Node): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "MetaProperty" &&
    node.object.meta.name === "import" &&
    node.property.type === "Identifier" &&
    (node.property.name === "dir" || node.property.name === "dirname")
  );
}

/** A string literal, or a template whose only expression is `import.meta.dir`. */
function literalString(node: Node | null, entryDir: string): string | undefined {
  const value = unwrapped(node);
  if (value?.type === "Literal") {
    return typeof value.value === "string" ? value.value : undefined;
  }
  if (value?.type !== "TemplateLiteral") {
    return;
  }
  let result = "";
  for (const [index, quasi] of value.quasis.entries()) {
    result += quasi.value.cooked ?? "";
    const expression = value.expressions[index];
    if (expression) {
      if (!isImportMetaDir(expression)) {
        return;
      }
      result += entryDir;
    }
  }
  return result;
}

function propertyKey(property: Node): string | undefined {
  if (property.type !== "Property" || property.computed) {
    return;
  }
  const key =
    property.key.type === "Identifier"
      ? property.key.name
      : property.key.type === "Literal"
        ? String(property.key.value)
        : undefined;
  // `__proto__: {...}` sets the prototype, whose keys the evaluated call reads.
  return key === "__proto__" ? undefined : key;
}

/** Nodes whose children may run or not: a `furin()` call under one is mounted only on some runs. */
const BRANCHING = new Set(["ConditionalExpression", "IfStatement", "LogicalExpression", "SwitchStatement"]);

/** `["a", "b"]`, also `as const` or `satisfies`: only string literals. */
function literalStrings(node: Node | null): string[] | undefined {
  const array = unwrapped(node);
  if (array?.type !== "ArrayExpression") {
    return;
  }
  const strings: string[] = [];
  for (const element of array.elements) {
    const value = unwrapped(element);
    if (value?.type !== "Literal" || typeof value.value !== "string") {
      return;
    }
    strings.push(value.value);
  }
  return strings;
}

/**
 * `furin({ i18n })`'s locales and tags as the evaluated call registers them,
 * when both are literal: tags given as a function are per site, so none are static.
 */
function literalI18n(node: Node | null): RouteI18n | undefined {
  const options = unwrapped(node);
  if (options?.type !== "ObjectExpression") {
    return;
  }
  let locales: string[] | undefined;
  let tags: string[] | undefined;
  for (const property of options.properties) {
    const key = propertyKey(property);
    if (key === undefined || property.type !== "Property" || property.kind !== "init") {
      return; // A spread or a getter can carry locales or tags.
    }
    const value = unwrapped(property.value);
    if (key === "locales") {
      locales = literalStrings(value);
    } else if (key === "tags") {
      tags =
        value?.type === "ArrowFunctionExpression" || value?.type === "FunctionExpression"
          ? []
          : literalStrings(value);
    }
  }
  return locales && locales.length > 0 && tags ? { locales, tags } : undefined;
}

/** One `furin({ ... })` call's mount, when its pagesDir, prefix, style and i18n locales are literals. */
function literalMount(call: Node, entryDir: string): FurinRegistration | undefined {
  const options = call.type === "CallExpression" ? unwrapped(call.arguments[0]) : null;
  if (options?.type !== "ObjectExpression") {
    return;
  }
  const values = new Map<string, string | undefined>();
  let site = false;
  let i18n: RouteI18n | undefined;
  for (const property of options.properties) {
    const key = propertyKey(property);
    if (key === undefined || property.type !== "Property") {
      return; // A spread can carry any option.
    }
    if (key === "i18n") {
      i18n = literalI18n(property.value);
      if (!i18n) {
        return; // Only evaluating the entry tells its locales.
      }
    }
    if (key === "site") {
      const value = unwrapped(property.value);
      if (value?.type === "Identifier" && value.name === "undefined") {
        continue;
      }
      if (value?.type !== "ObjectExpression") {
        return; // Only evaluating the entry tells whether it is set.
      }
      site = true;
    }
    if (key === "pagesDir" || key === "prefix" || key === "style") {
      values.set(key, literalString(property.value, entryDir));
      if (values.get(key) === undefined) {
        return;
      }
    }
  }
  const style = values.get("style");
  if (style !== "nextjs" && style !== "tanstack") {
    return;
  }
  return {
    pagesDir: values.get("pagesDir") ?? DEFAULT_PAGES_DIRS[style],
    prefix: normalizePrefix(values.get("prefix")),
    ...(site ? { site: true as const } : {}),
    style,
    ...(i18n ? { i18n } : {}),
  };
}

/**
 * The entry's own `furin()` mounts read from its source, or `undefined` when
 * one is not literal (or none is written there) and only evaluation can tell.
 */
function literalFurinMounts(serverEntry: string): FurinRegistration[] | undefined {
  const { program } = parseSource(readFileSync(serverEntry, "utf8"), detectLangFromPath(serverEntry));
  const furinNames = new Set<string>();
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration" && statement.source.value === "@teyik0/furin") {
      for (const specifier of statement.specifiers) {
        if (importedName(specifier) === "furin") {
          furinNames.add(localName(specifier));
        }
      }
    }
  }
  const isFurinCall = (node: Node) =>
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    furinNames.has(node.callee.name);
  const calls: Node[] = [];
  let branched = false;
  walkAST(program, (node) => {
    if (isFurinCall(node)) {
      calls.push(node);
    } else if (BRANCHING.has(node.type)) {
      walkAST(node, (inner) => {
        branched ||= isFurinCall(inner);
      });
    }
  });
  if (branched) {
    return; // Only evaluating the entry tells which calls run.
  }
  const entryDir = dirname(serverEntry);
  const mounts = calls.map((call) => literalMount(call, entryDir));
  return mounts.length > 0 && mounts.every((mount) => mount !== undefined)
    ? (mounts as FurinRegistration[])
    : undefined;
}

/**
 * The `furin()` mounts the server entry declares. Literal calls are read from
 * its source, so typegen needs none of the app's runtime env; otherwise the
 * entry is evaluated in a child process, so application code never loads
 * into the build process.
 */
export async function discoverFurinMounts(
  serverEntry: string,
  rootDir: string
): Promise<FurinRegistration[]> {
  const literal = literalFurinMounts(serverEntry);
  if (literal) {
    return literal;
  }
  const resultPath = join(rootDir, ".furin", "build", `mounts-${crypto.randomUUID()}.json`);
  const child = Bun.spawn([process.execPath, DISCOVERY_PROCESS, serverEntry, resultPath], {
    cwd: rootDir,
    env: { ...process.env, NODE_ENV: "production" },
    stderr: "pipe",
    stdout: "pipe",
  });
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exitCode !== 0) {
      throw new Error(
        `[furin] Evaluating ${toPosixPath(serverEntry)} to find its furin() mounts failed:\n${stderr}\n${stdout}\n` +
          "Fix the server entry, or list the mounted apps in config.apps."
      );
    }
    return JSON.parse(readFileSync(resultPath, "utf8")) as FurinRegistration[];
  } finally {
    rmSync(resultPath, { force: true });
  }
}
