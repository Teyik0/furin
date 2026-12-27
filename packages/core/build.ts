import { $ } from "bun";

$.cwd(import.meta.dir);

await $`rm -rf dist bin`;
await $`rm -f tsconfig.dts.tsbuildinfo`;
await $`bunx tsc --project tsconfig.dts.json`;

// Bun runs the published `src/` directly (the `bun` export condition), so
// `dist/` only holds what Bun cannot take from `src/`: declarations and the
// browser bundles.
const shared = {
  external: [
    "elysia",
    "drizzle-orm",
    "react",
    "react-dom",
    "react-server-dom-webpack",
    "@elysia/static",
    "yuku-parser",
  ],
  format: "esm" as const,
  minify: false,
  outdir: `${import.meta.dir}/dist`,
  root: `${import.meta.dir}/src`,
  sourcemap: false,
};

await Promise.all([
  // Browser entries, loaded by apps in dev and production: built together so
  // their shared modules (document, router and query contexts) exist once.
  Bun.build({
    ...shared,
    entrypoints: [
      `${import.meta.dir}/src/client.ts`,
      `${import.meta.dir}/src/client/internal.ts`,
      `${import.meta.dir}/src/client/link.tsx`,
      `${import.meta.dir}/src/client/router/search/index.ts`,
      `${import.meta.dir}/src/rsc-client.ts`,
    ],
    // The app's build decides the mode: Bun would otherwise inline "development".
    define: { "process.env.NODE_ENV": "process.env.NODE_ENV" },
    // The app's client build decides whether the router logger ships.
    external: [...shared.external, "evlog"],
    jsx: { development: false },
    naming: { chunk: "client/chunks/[name]-[hash].[ext]" },
    splitting: true,
    target: "browser",
  }),
  Bun.build({
    ...shared,
    entrypoints: [`${import.meta.dir}/src/sync-client.ts`],
    target: "browser",
  }),
]);

// Copy ambient declaration so it is available for the ./env export.
await $`cp src/env.d.ts dist/env.d.ts`;
