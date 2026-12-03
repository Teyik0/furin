// ── HTML template state (per furin instance) ────────────────────────────────

import { readFileSync } from "node:fs";
import type { ClientPreloadManifest } from "../../build/preload-manifest.ts";
import { setClientModuleHrefResolver } from "../../client/client-module.ts";
import type { DocumentAssets } from "../../client/document.tsx";
import { ROUTE_STYLES_ID } from "../../client/router/route-styles.ts";
import { injectBrowserEventsClient } from "../browser-events/plugin.ts";
import { injectInstrumentationClient } from "../devtools/instrumentation.ts";
import {
  allStateBuckets,
  currentInstance,
  defaultInstanceBucket,
  type FurinInstance,
  instanceSlot,
} from "../instance.ts";

interface TemplateState {
  devAssets: { assets: DocumentAssets; ts: number } | null;
  devCache: { html: string; ts: number } | null;
  prodAssets: DocumentAssets | null;
  prodContent: string | null;
  prodPath: string | null;
  prodPreload: ClientPreloadManifest | null;
}

const instanceTemplateState = instanceSlot(
  (): TemplateState => ({
    devAssets: null,
    devCache: null,
    prodAssets: null,
    prodContent: null,
    prodPath: null,
    prodPreload: null,
  })
);

const DEV_TEMPLATE_TTL_MS = 1000;
const TAG_ATTRIBUTE_PATTERN = /([A-Za-z][\w:-]*)="([^"]*)"/g;
const BUILD_ID_META_PATTERN = /<meta\s+name="furin-build-id"\s+content="([^"]+)"\s*>/;
const ROUTE_STYLES_PATTERN = new RegExp(
  `<script type="application/json" id="${ROUTE_STYLES_ID}">([^<]*)</script>`
);

function attributesOf(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of tag.matchAll(TAG_ATTRIBUTE_PATTERN)) {
    const [, name, value] = match;
    if (name !== undefined && value !== undefined) {
      attributes.set(name.toLowerCase(), value);
    }
  }
  return attributes;
}

function moduleAssetsFromTemplate(template: string): {
  entryModule: string | undefined;
  frameworkModules: readonly string[];
} {
  const frameworkModules: string[] = [];
  let entryModule: string | undefined;
  let bunEntryFound = false;
  for (const tag of template.match(/<script\b[^>]*>/g) ?? []) {
    const attributes = attributesOf(tag);
    const src = attributes.get("src");
    if (attributes.has("data-furin-framework-module") && src !== undefined) {
      frameworkModules.push(src);
      continue;
    }
    if (attributes.get("type") !== "module" || src === undefined) {
      continue;
    }
    if (tag.includes("data-bun-dev-server-script")) {
      entryModule = src;
      bunEntryFound = true;
    } else if (!bunEntryFound) {
      entryModule = src;
    }
  }
  const browserEventsIndex = frameworkModules.findIndex((src) =>
    src.endsWith("/_furin/events/client.js")
  );
  if (browserEventsIndex > 0) {
    const [browserEventsModule] = frameworkModules.splice(browserEventsIndex, 1);
    if (browserEventsModule !== undefined) {
      frameworkModules.unshift(browserEventsModule);
    }
  }
  return { entryModule, frameworkModules };
}

export function documentAssetsFromTemplate(template: string): DocumentAssets {
  const stylesheets: string[] = [];
  let faviconHref: string | undefined;
  for (const tag of template.match(/<link\b[^>]*>/g) ?? []) {
    const attributes = attributesOf(tag);
    const rel = attributes.get("rel");
    const href = attributes.get("href");
    if (rel === "stylesheet" && href !== undefined) {
      stylesheets.push(href);
    } else if (rel === "icon") {
      faviconHref = href;
    }
  }

  const { entryModule, frameworkModules } = moduleAssetsFromTemplate(template);
  const routeStylesJson = template.match(ROUTE_STYLES_PATTERN)?.[1];

  return {
    buildId: template.match(BUILD_ID_META_PATTERN)?.[1],
    entryModule,
    faviconHref,
    frameworkModules,
    routeStyles: routeStylesJson === undefined ? undefined : JSON.parse(routeStylesJson),
    staticMode: template.includes('<meta name="furin-mode" content="static">'),
    stylesheets,
  };
}

export async function getDevTemplate(origin: string): Promise<string> {
  const instance = currentInstance();
  const state = instanceTemplateState(instance);
  if (state.devCache && Date.now() - state.devCache.ts < DEV_TEMPLATE_TTL_MS) {
    return state.devCache.html;
  }
  // Each instance's HMR entry is mounted under its own prefix.
  const entryPath = `${instance.prefix}/_bun_hmr_entry`;
  const r = await fetch(`${origin}${entryPath}`);
  if (!r.ok) {
    throw new Error(`${entryPath} returned ${r.status}`);
  }
  const { injectDevDiagnosticClient } = await import("../dev/plugin.ts");
  const html = injectDevDiagnosticClient(
    injectInstrumentationClient(
      injectBrowserEventsClient(await r.text(), instance.prefix),
      instance.prefix
    ),
    instance.prefix
  );
  state.devCache = { html, ts: Date.now() };
  return html;
}

export async function getDevDocumentAssets(origin: string): Promise<DocumentAssets> {
  const state = instanceTemplateState(currentInstance());
  if (state.devAssets && Date.now() - state.devAssets.ts < DEV_TEMPLATE_TTL_MS) {
    return state.devAssets.assets;
  }
  const { extensionErrorFilterScript } = await import("../dev/plugin.ts");
  const assets = {
    ...documentAssetsFromTemplate(await getDevTemplate(origin)),
    extensionErrorFilterScript,
  };
  state.devAssets = { assets, ts: Date.now() };
  return assets;
}

export function setProductionTemplatePath(path: string | null, instance?: FurinInstance): void {
  const state = instanceTemplateState(instance ?? currentInstance());
  state.prodPath = path;
  state.prodAssets = null;
  state.prodContent = null;
}

export function setProductionTemplateContent(content: string, instance?: FurinInstance): void {
  const state = instanceTemplateState(instance ?? currentInstance());
  state.prodPath = null;
  state.prodContent = content;
  state.prodAssets = documentAssetsFromTemplate(content);
}

export function getProductionDocumentAssets(): DocumentAssets | null {
  const own = readDocumentAssets(instanceTemplateState(currentInstance()));
  if (own !== null) {
    return own;
  }
  return readDocumentAssets(instanceTemplateState(defaultInstanceBucket()));
}

export function getProductionTemplate(): string | null {
  const own = readTemplate(instanceTemplateState(currentInstance()));
  if (own !== null) {
    return own;
  }
  // Config-before-mount fallback: `setProductionTemplateContent()` called
  // before any furin() registration lands on the default bucket — treat that
  // as a process-wide default template.
  const fallback = instanceTemplateState(defaultInstanceBucket());
  return readTemplate(fallback);
}

function readTemplate(state: TemplateState): string | null {
  if (state.prodContent !== null) {
    return state.prodContent;
  }
  if (!state.prodPath) {
    return null;
  }
  try {
    state.prodContent = readFileSync(state.prodPath, "utf8");
    return state.prodContent;
  } catch {
    return null;
  }
}

function readDocumentAssets(state: TemplateState): DocumentAssets | null {
  if (state.prodAssets !== null) {
    return state.prodAssets;
  }
  const template = readTemplate(state);
  if (template === null) {
    return null;
  }
  state.prodAssets = documentAssetsFromTemplate(template);
  return state.prodAssets;
}

export function setProductionPreloadManifest(
  manifest: ClientPreloadManifest,
  instance?: FurinInstance
): void {
  instanceTemplateState(instance ?? currentInstance()).prodPreload = manifest;
}

/** The client build's preload manifest, or `null` in dev and before a build. */
export function getProductionPreloadManifest(): ClientPreloadManifest | null {
  return (
    instanceTemplateState(currentInstance()).prodPreload ??
    instanceTemplateState(defaultInstanceBucket()).prodPreload
  );
}

// Server-side clientModule() calls carry a build key instead of chunk URLs.
setClientModuleHrefResolver((key) => getProductionPreloadManifest()?.modules[key] ?? []);

/** @internal test-only — resets all template state */
export function __resetTemplateState(): void {
  for (const instance of allStateBuckets()) {
    const state = instanceTemplateState(instance);
    state.devAssets = null;
    state.devCache = null;
    state.prodAssets = null;
    state.prodContent = null;
    state.prodPath = null;
    state.prodPreload = null;
  }
}
