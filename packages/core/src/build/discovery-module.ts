import { pruneOrphanedCode } from "../plugin/dead-code-elimination.ts";
import { parseModule, replaceRange } from "../plugin/module-transform.ts";
import { collectDefineRouteBindings, exportedRouteChain } from "../plugin/route-chains.ts";

/** Stub route behavior while preserving module initialization and public metadata. */
export function discoveryModule(
  code: string,
  path: string,
  loader: "js" | "jsx" | "ts" | "tsx"
): string {
  const module = parseModule(code, `${path}.${loader}`);
  const chain = exportedRouteChain(module.program, collectDefineRouteBindings(module.program));
  if (!chain) {
    return code;
  }
  for (const { call, method } of chain.calls) {
    if (method === "config") {
      continue;
    }
    for (const argument of call.arguments) {
      replaceRange(module, argument.start, argument.end, "() => undefined");
    }
  }
  pruneOrphanedCode(module, new Set(), { effects: "keep", exports: "keep" });
  return module.source.toString();
}

export function discoveryModuleFilter(pagesDirs: readonly string[]): RegExp {
  const directories = pagesDirs
    .map((path) => path.split(/[\\/]/).map(RegExp.escape).join("[\\\\/]"))
    .join("|");
  return new RegExp(`^(?:${directories})[\\\\/].*\\.[cm]?[jt]sx?$`);
}
