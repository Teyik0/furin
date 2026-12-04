import { dirname, isAbsolute, resolve } from "node:path";
import { toPosixPath } from "../shared/utils/index.ts";
import { isFurinPackageImport, moduleGraphNode } from "./module-graph.ts";

/** Fingerprint server imports without importing their code into the client bundle. */
export function hmrDependencySignature(imports: Set<string>, filename: string): string | undefined {
  const routePath = resolve(filename);
  const visited = new Set<string>();
  const hash = new Bun.CryptoHasher("sha256");
  const visit = (specifier: string, importer: string): boolean => {
    if (isFurinPackageImport(specifier)) {
      return true;
    }
    const path = Bun.resolveSync(specifier, dirname(importer));
    // A helper can read route exports that are absent from the loader's AST.
    if (path === routePath) {
      return false;
    }
    hash.update(JSON.stringify([specifier, path]));
    if (!isAbsolute(path) || toPosixPath(path).includes("/node_modules/") || visited.has(path)) {
      return true;
    }
    visited.add(path);
    const module = moduleGraphNode(path);
    hash.update(module.hash);
    return module.imports.every((dependency) => visit(dependency, path));
  };
  try {
    for (const specifier of imports) {
      if (!visit(specifier, routePath)) {
        return;
      }
    }
    return hash.digest("hex");
  } catch {
    // An unresolved/invalid dependency must keep the conservative refresh path.
  }
}
