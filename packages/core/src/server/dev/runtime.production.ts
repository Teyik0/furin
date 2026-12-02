import { type AnyElysia, Elysia } from "elysia";

export function createDevDiagnosticPlugin(
  _store: undefined,
  _instance: unknown,
  _reconcileRoutes: unknown
): AnyElysia {
  return new Elysia();
}

export function createDevelopmentBrowserEventSources(
  _instance: unknown,
  _diagnostics: undefined
): readonly never[] {
  return [];
}

export function devDiagnosticStore(): undefined {
  // Development-only state is absent from production bundles.
}

export function devGraph(): never {
  throw new Error("[furin] Development route state is unavailable in production.");
}

export function moduleVersionGraph(): never {
  throw new Error("[furin] Development module versions are unavailable in production.");
}

export function developmentGraphs(): readonly never[] {
  return [];
}

export function injectDevDiagnosticClient(html: string, _basePath: string): string {
  return html;
}

export function createDevRuntime(): never {
  throw new Error("[furin] The development runtime is unavailable in production bundles.");
}
