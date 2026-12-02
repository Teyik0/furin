import { moduleVersionGraph } from "../dev/graph.ts";

export function routeModuleSourceVersion(path: string): string {
  // A version only advances when the source or a recorded dependency changes,
  // so an unchanged module keeps one ESM identity for every importer.
  return moduleVersionGraph().sourceVersion(path);
}
