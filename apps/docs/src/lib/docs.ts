import type { RouteManifest } from "@teyik0/furin/link";

import { getDocsPlatform } from "./docs-platform";

export type OpenInTarget = "github" | "chatgpt" | "claude" | "cursor" | "copilot";

export interface DocNavItem {
  description: string;
  githubPath: string;
  href: keyof RouteManifest;
  label: string;
  openIn: OpenInTarget[];
  sourcePath: string;
  title: string;
}

export interface DocNavSection {
  items: DocNavItem[];
  title: string;
}

const DEFAULT_OPEN_IN: OpenInTarget[] = ["github", "chatgpt", "claude", "cursor", "copilot"];

export const DOCS_NAV: DocNavSection[] = [
  {
    items: [
      {
        description: "Overview of Furin and where to go next.",
        githubPath: "apps/docs/src/content/docs/introduction.mdx",
        href: "/docs",
        label: "Introduction",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/introduction.mdx",
        title: "Documentation",
      },
      {
        description: "Install Furin, pick a starter, and boot your first app.",
        githubPath: "apps/docs/src/content/docs/getting-started.mdx",
        href: "/docs/getting-started",
        label: "Getting Started",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/getting-started.mdx",
        title: "Getting Started",
      },
      {
        description: "Choose between Furin, Next.js, and TanStack Start from concrete tradeoffs.",
        githubPath: "apps/docs/src/content/docs/comparison.mdx",
        href: "/docs/comparison",
        label: "Comparison",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/comparison.mdx",
        title: "Next.js vs TanStack Start vs Furin",
      },
      {
        description: "What changes when you move an app from Next.js, TanStack Start or Furin 0.8.",
        githubPath: "apps/docs/src/content/docs/migrating.mdx",
        href: "/docs/migrating",
        label: "Migrating",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/migrating.mdx",
        title: "Migrating",
      },
    ],
    title: "Start Here",
  },
  {
    items: [
      {
        description:
          "Next.js and TanStack Start file conventions, params, catch-all routes, and typed links.",
        githubPath: "apps/docs/src/content/docs/routing.mdx",
        href: "/docs/routing",
        label: "File-Based Routing",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/routing.mdx",
        title: "File-Based Routing",
      },
      {
        description: "Compose shared UI and loaders with layout files.",
        githubPath: "apps/docs/src/content/docs/layouts.mdx",
        href: "/docs/layouts",
        label: "Nested Layouts",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/layouts.mdx",
        title: "Nested Layouts",
      },
      {
        description: "Typed links, search state, preloading, refresh, and scroll behaviour.",
        githubPath: "apps/docs/src/content/docs/link-navigation.mdx",
        href: "/docs/link-navigation",
        label: "Link & Navigation",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/link-navigation.mdx",
        title: "Link & Navigation",
      },
      {
        description: ".error(), .notFound(), notFound(), safe messages, and recovery.",
        githubPath: "apps/docs/src/content/docs/error-handling.mdx",
        href: "/docs/error-handling",
        label: "Error Handling",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/error-handling.mdx",
        title: "Error Handling",
      },
      {
        description: "Titles, metadata, canonical links, JSON-LD, styles, and scripts.",
        githubPath: "apps/docs/src/content/docs/head-seo.mdx",
        href: "/docs/head-seo",
        label: "Head & SEO",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/head-seo.mdx",
        title: "Head & SEO",
      },
      {
        description:
          "Serve every page under a locale prefix, redirect by cookie and Accept-Language, and plug in Paraglide.",
        githubPath: "apps/docs/src/content/docs/i18n.mdx",
        href: "/docs/i18n",
        label: "Internationalization",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/i18n.mdx",
        title: "Internationalization",
      },
    ],
    title: "Routing",
  },
  {
    items: [
      {
        description: "Server loaders, typed params/query, parent data, and request-only data.",
        githubPath: "apps/docs/src/content/docs/data-loading.mdx",
        href: "/docs/data-loading",
        label: "Data Loading",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/data-loading.mdx",
        title: "Data Loading",
      },
      {
        description: "Stream explicitly deferred loader fields through React Suspense.",
        githubPath: "apps/docs/src/content/docs/defer.mdx",
        href: "/docs/defer",
        label: "Deferred Data",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/defer.mdx",
        title: "Deferred Data",
      },
      {
        description: "Choose SSR, SSG, or ISR explicitly for every route.",
        githubPath: "apps/docs/src/content/docs/rendering.mdx",
        href: "/docs/rendering",
        label: "Rendering Modes",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/rendering.mdx",
        title: "Rendering Modes",
      },
      {
        description: "Understand route caches, ETags, tags, and on-demand invalidation.",
        githubPath: "apps/docs/src/content/docs/caching.mdx",
        href: "/docs/caching",
        label: "Caching",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/caching.mdx",
        title: "Caching",
      },
    ],
    title: "Data & Rendering",
  },
  {
    items: [
      {
        description: "Run Elysia API routes alongside your pages in one process.",
        githubPath: "apps/docs/src/content/docs/api-routes.mdx",
        href: "/docs/api-routes",
        label: "API Routes",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/api-routes.mdx",
        title: "API Routes",
      },
      {
        description: "Add idempotent mutations and cross-client cache invalidation.",
        githubPath: "apps/docs/src/content/docs/sync.mdx",
        href: "/docs/sync",
        label: "Sync & Invalidations",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/sync.mdx",
        title: "Sync & Invalidations",
      },
      {
        description: "Pass Bun plugins through Furin for assets and transforms.",
        githubPath: "apps/docs/src/content/docs/plugins.mdx",
        href: "/docs/plugins",
        label: "Plugins",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/plugins.mdx",
        title: "Plugins",
      },
      {
        description:
          "Mount several furin apps in one server under prefixes, and package apps as prebuilt Elysia plugins.",
        githubPath: "apps/docs/src/content/docs/multi-instance.mdx",
        href: "/docs/multi-instance",
        label: "Multi-Instance",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/multi-instance.mdx",
        title: "Multi-Instance & Micro-Frontends",
      },
      {
        description: "Built-in evlog integration: request logs, client-side drain, and adapters.",
        githubPath: "apps/docs/src/content/docs/logging.mdx",
        href: "/docs/logging",
        label: "Logging",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/logging.mdx",
        title: "Logging",
      },
      {
        description: "Test pages, API routes and components with bun test and app.handle().",
        githubPath: "apps/docs/src/content/docs/testing.mdx",
        href: "/docs/testing",
        label: "Testing",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/testing.mdx",
        title: "Testing",
      },
      {
        description: "Deploy Bun servers, binaries, static exports, or packaged Furin apps.",
        githubPath: "apps/docs/src/content/docs/deployment.mdx",
        href: "/docs/deployment",
        label: "Deployment",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/deployment.mdx",
        title: "Deployment",
      },
      {
        description: "Reference every furin.config.ts field and its precedence.",
        githubPath: "apps/docs/src/content/docs/configuration.mdx",
        href: "/docs/configuration",
        label: "Configuration",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/configuration.mdx",
        title: "Configuration Reference",
      },
      {
        description: "Build and preview commands, flags, targets, and output locations.",
        githubPath: "apps/docs/src/content/docs/cli.mdx",
        href: "/docs/cli",
        label: "CLI Reference",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/cli.mdx",
        title: "CLI Reference",
      },
    ],
    title: "Server & Operations",
  },
  {
    items: [
      {
        description: "How Bun HMR and Furin SSR stay aligned in development.",
        githubPath: "apps/docs/src/content/docs/dev-hmr.mdx",
        href: "/docs/dev-hmr",
        label: "Dev Mode HMR",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/docs/dev-hmr.mdx",
        title: "Dev Mode HMR",
      },
    ],
    title: "Internals",
  },
];

export const DESKTOP_DOCS_NAV: DocNavSection[] = [
  {
    title: "Start Here",
    items: [
      {
        description: "How Furin packages your existing React and Elysia app with Electrobun.",
        githubPath: "apps/docs/src/content/desktop/overview.mdx",
        href: "/docs/desktop",
        label: "Overview",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/overview.mdx",
        title: "Desktop overview",
      },
      {
        description: "Install the integration, prepare the SDK and configure your project.",
        githubPath: "apps/docs/src/content/desktop/installation.mdx",
        href: "/docs/desktop/installation",
        label: "Installation",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/installation.mdx",
        title: "Desktop installation",
      },
      {
        description: "Open your Furin app in a managed native window.",
        githubPath: "apps/docs/src/content/desktop/first-window.mdx",
        href: "/docs/desktop/first-window",
        label: "First Window",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/first-window.mdx",
        title: "Your first desktop window",
      },
    ],
  },
  {
    title: "Build Your App",
    items: [
      {
        description:
          "Share one Bun backend, routes and application lifecycle between web and desktop.",
        githubPath: "apps/docs/src/content/desktop/integration.mdx",
        href: "/docs/desktop/integration",
        label: "Furin Integration",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/integration.mdx",
        title: "Integrate Furin and Elysia",
      },
      {
        description: "Manage native windows, background mode and coordinated shutdown.",
        githubPath: "apps/docs/src/content/desktop/windows.mdx",
        href: "/docs/desktop/windows",
        label: "Windows & Lifecycle",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/windows.mdx",
        title: "Windows and lifecycle",
      },
      {
        description: "Detect the current interface and open the system browser with useDesktop().",
        githubPath: "apps/docs/src/content/desktop/bridge.mdx",
        href: "/docs/desktop/bridge",
        label: "React & Typed Bridge",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/bridge.mdx",
        title: "React and the typed desktop bridge",
      },
      {
        description: "Use Electrobun menus, trays, events and original SDK types.",
        githubPath: "apps/docs/src/content/desktop/native-apis.mdx",
        href: "/docs/desktop/native-apis",
        label: "Native APIs",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/native-apis.mdx",
        title: "Native APIs and SDK modules",
      },
    ],
  },
  {
    title: "Ship",
    items: [
      {
        description: "Package your app, select renderers and include runtime dependencies.",
        githubPath: "apps/docs/src/content/desktop/build.mdx",
        href: "/docs/desktop/build",
        label: "Build & Distribute",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/build.mdx",
        title: "Build and distribute a desktop app",
      },
      {
        description: "Configure SDK signing and notarization through furin.config.ts.",
        githubPath: "apps/docs/src/content/desktop/signing.mdx",
        href: "/docs/desktop/signing",
        label: "Signing",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/signing.mdx",
        title: "Sign your desktop app",
      },
      {
        description: "Coordinate update installation with the application's shutdown lifecycle.",
        githubPath: "apps/docs/src/content/desktop/updates.mdx",
        href: "/docs/desktop/updates",
        label: "Updates",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/updates.mdx",
        title: "Desktop updates",
      },
    ],
  },
  {
    title: "Reference",
    items: [
      {
        description: "Native host startup, sessions, window management, and packaging.",
        githubPath: "apps/docs/src/content/desktop/architecture.mdx",
        href: "/docs/desktop/architecture",
        label: "Architecture",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/architecture.mdx",
        title: "Desktop architecture",
      },
      {
        description: "Move a tofu-style standalone Electrobun app to Furin Desktop.",
        githubPath: "apps/docs/src/content/desktop/migration.mdx",
        href: "/docs/desktop/migration",
        label: "Migrating To Furin Desktop",
        openIn: DEFAULT_OPEN_IN,
        sourcePath: "src/content/desktop/migration.mdx",
        title: "Migrating to Furin Desktop",
      },
    ],
  },
];

export function getDocsNavigation(pathname: string): DocNavSection[] {
  return getDocsPlatform(pathname) === "desktop" ? DESKTOP_DOCS_NAV : DOCS_NAV;
}

/** Previous and next pages of a doc, within its own documentation area. */
export function getDocNeighbors(pathname: string): {
  next: DocNavItem | null;
  prev: DocNavItem | null;
} {
  const items = getDocsNavigation(pathname).flatMap((section) => section.items);
  const index = items.findIndex((doc) => doc.href === pathname);
  if (index === -1) {
    return { next: null, prev: null };
  }
  return { next: items[index + 1] ?? null, prev: items[index - 1] ?? null };
}

export const DOCS_CARDS = [...DOCS_NAV, ...DESKTOP_DOCS_NAV].flatMap((section) => section.items);

export const DOCS_BY_PATH = Object.fromEntries(DOCS_CARDS.map((doc) => [doc.href, doc])) as Record<
  keyof RouteManifest,
  DocNavItem
>;

export function getDocByPath(pathname: string): DocNavItem | undefined {
  return DOCS_BY_PATH[pathname as keyof RouteManifest];
}

function trimPrompt(markdown: string): string {
  const prompt = [
    "Use this Furin documentation page as context.",
    "Prefer answers grounded in this exact page.",
    "",
    markdown,
  ].join("\n");

  return prompt.length > 5000 ? `${prompt.slice(0, 5000)}\n\n[truncated]` : prompt;
}

export function buildOpenInUrl(
  target: OpenInTarget,
  doc: DocNavItem,
  markdown: string
): string | null {
  const prompt = encodeURIComponent(trimPrompt(markdown));

  switch (target) {
    case "github":
      return `https://github.com/teyik0/furin/blob/main/${doc.githubPath}`;
    case "chatgpt":
      return `https://chatgpt.com/?q=${prompt}`;
    case "claude":
      return `https://claude.ai/new?q=${prompt}`;
    case "cursor":
      return "https://cursor.com";
    case "copilot":
      return "https://github.com/copilot";
    default:
      return null;
  }
}
