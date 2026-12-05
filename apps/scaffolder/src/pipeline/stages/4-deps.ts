import { BUNDLED_FURIN_VERSION } from "../../furin-version.ts";
import type { PackageCatalog } from "../../package-catalog.ts";
import { getPackageCatalog } from "../../package-catalog.ts";
import type { PipelineContext } from "../context.ts";

type TokenMap = Record<string, string>;

function buildTokenMap(catalog: PackageCatalog, furinVersion: string): TokenMap {
  return {
    "{{BIOME_VERSION}}": catalog["@biomejs/biome"],
    "{{BUN_PLUGIN_TAILWIND_VERSION}}": catalog["bun-plugin-tailwind"],
    "{{CLSX_VERSION}}": catalog.clsx,
    "{{CVA_VERSION}}": catalog["class-variance-authority"],
    "{{ELYSIA_VERSION}}": catalog.elysia,
    "{{EVLOG_VERSION}}": catalog.evlog,
    "{{EXACT_MIRROR_VERSION}}": catalog["exact-mirror"],
    "{{FURIN_VERSION}}": furinVersion,
    "{{LUCIDE_REACT_VERSION}}": catalog["lucide-react"],
    "{{RADIX_UI_SLOT_VERSION}}": catalog["@radix-ui/react-slot"],
    "{{REACT_DOM_VERSION}}": catalog["react-dom"],
    "{{REACT_VERSION}}": catalog.react,
    "{{TAILWIND_MERGE_VERSION}}": catalog["tailwind-merge"],
    "{{TAILWIND_VERSION}}": catalog.tailwindcss,
    "{{TW_ANIMATE_VERSION}}": catalog["tw-animate-css"],
    "{{TYPEBOX_VERSION}}": catalog.typebox,
    "{{TYPES_BUN_VERSION}}": catalog["@types/bun"],
    "{{TYPES_REACT_DOM_VERSION}}": catalog["@types/react-dom"],
    "{{TYPES_REACT_VERSION}}": catalog["@types/react"],
    "{{TYPESCRIPT_VERSION}}": catalog.typescript,
    "{{ULTRACITE_VERSION}}": catalog.ultracite,
  };
}

function resolveVersions(deps: Record<string, string>, tokenMap: TokenMap): Record<string, string> {
  return Object.fromEntries(
    Object.entries(deps).map(([name, version]) => [name, tokenMap[version] ?? version])
  );
}

export function stage4Deps(ctx: PipelineContext): void {
  if (!ctx.manifest) {
    throw new Error("Manifest not loaded — stage2Selection must run first.");
  }

  const catalog = getPackageCatalog();

  // Pin the Furin release this scaffolder was built with: its templates use that
  // release's APIs, and npm's `latest` tag does not follow prereleases.
  const furinVersion = `^${BUNDLED_FURIN_VERSION}`;

  // Expose on context so Stage 1 and the EJS vars can reference it.
  ctx.furinVersion = furinVersion;

  const tokenMap = buildTokenMap(catalog, furinVersion);

  ctx.dependencies = resolveVersions(ctx.manifest.dependencies, tokenMap);
  ctx.devDependencies = resolveVersions(ctx.manifest.devDependencies, tokenMap);
}
