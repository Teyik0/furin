import { readFileSync, statSync } from "node:fs";
import { detectLoaderFromPath, SCRIPT_FILE_FILTER } from "../server/lang-detect.ts";

/** One application module as last read. */
export interface ModuleGraphNode {
  /** sha256 of the file's bytes. */
  hash: string;
  /** Import specifiers, as written; empty for a non-script file. */
  imports: string[];
}

interface CachedModule extends ModuleGraphNode {
  mtimeNs: bigint;
  size: bigint;
}

/**
 * Every module the dev graph walkers visited. Routes share most of their
 * imports, so a save re-reads only the files whose mtime or size changed.
 */
const modules = new Map<string, CachedModule>();

export function moduleGraphNode(path: string): ModuleGraphNode {
  const { mtimeNs, size } = statSync(path, { bigint: true });
  const cached = modules.get(path);
  if (cached?.mtimeNs === mtimeNs && cached.size === size) {
    return cached;
  }
  const bytes = readFileSync(path);
  const node: CachedModule = {
    hash: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    imports: SCRIPT_FILE_FILTER.test(path)
      ? new Bun.Transpiler({ loader: detectLoaderFromPath(path) })
          .scanImports(bytes.toString("utf8"))
          .map((imported) => imported.path)
      : [],
    mtimeNs,
    size,
  };
  modules.set(path, node);
  return node;
}

/** Furin's own modules are framework internals, not application dependencies. */
export function isFurinPackageImport(specifier: string): boolean {
  return (
    specifier === "furin" ||
    specifier.startsWith("furin/") ||
    specifier === "@teyik0/furin" ||
    specifier.startsWith("@teyik0/furin/")
  );
}
