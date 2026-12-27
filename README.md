<div align="center">
  <img src="apps/docs/public/furin-logo.webp" alt="Furin" width="120" />
  <h1>Furin</h1>
  <p>React meta-framework powered by Elysia and Bun — file-based routing, SSR, SSG, ISR, and full TypeScript inference.</p>

  <a href="https://www.npmjs.com/package/@teyik0/furin"><img src="https://img.shields.io/npm/v/%40teyik0%2Ffurin?style=flat-square&logo=npm&color=orange" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@teyik0/furin"><img src="https://img.shields.io/npm/dm/%40teyik0%2Ffurin?style=flat-square&color=orange" alt="npm downloads" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/teyik0/furin?style=flat-square" alt="License" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/bun-%3E%3D1.4.0-f5d147?style=flat-square&logo=bun&logoColor=black" alt="Bun" /></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" /></a>
</div>

---

## Quick Start

```bash
bun create furin@latest my-app
cd my-app
bun run dev
```

Furin supports Elysia `~2.0.0-rc.13` (release candidates from rc.13 and every 2.0.x patch) while Elysia 2 is a release candidate; a weekly workflow tests the latest `elysia@rc` release. Furin reads some Elysia internals, so a new Elysia minor needs a Furin release that widens the range.

For the shadcn/ui starter:

```bash
bun create furin@latest my-app --template full
```

## Documentation

Full API reference, rendering modes, routing, and deployment guides at **[teyik0.github.io/furin](https://teyik0.github.io/furin/)**. Desktop packaging with Electrobun `~2.0.8` is covered in the [desktop guides](https://teyik0.github.io/furin/docs/desktop).

## Monorepo

| Workspace | Description |
|---|---|
| [`packages/core`](packages/core) | Core library — `@teyik0/furin` |
| [`apps/docs`](apps/docs) | Documentation site |
| [`examples/task-manager`](examples/task-manager) | Example: task manager app |
| [`examples/weather`](examples/weather) | Example: weather app |
| [`packages/electrobun`](packages/electrobun) | Optional Electrobun desktop integration — `@teyik0/furin-electrobun` |
| [`examples/electrobun-todo`](examples/electrobun-todo) | Example: Relay todo app with the same web and Electrobun UI |

## Workspace Commands

```bash
bun run fix       # lint & format
bun run test      # run all tests
bun run build     # build all packages
bun run generate  # once per clone, after a build: the types bun check needs
bun check         # type-check
```

## Releases

Each published workspace owns its version in `package.json`. Publishing a
GitHub Release selects **one** npm package through its tag:

| Release tag | Package | Version source |
|---|---|---|
| `v0.9.0-alpha.1` | `@teyik0/furin` | `packages/core/package.json` |
| `electrobun-v0.2.0` | `@teyik0/furin-electrobun` | `packages/electrobun/package.json` |
| `create-furin-v0.4.1` | `create-furin` | `apps/scaffolder/package.json` |

To release, update only the selected manifest and the Bun lockfile, commit the
change, wait for CI, then publish the matching GitHub Release. A draft release or
a tag push alone does not publish npm packages. The workflow rejects a tag whose
package name or version differs from the manifest. GitHub's prerelease checkbox
must match the version: prereleases use npm's `next` tag, stable versions use
`latest`.

Electrobun also verifies that npm already contains a core version satisfying its
declared peer range. When new SDK functionality requires a newer core, publish
that compatible core **first**, then Electrobun. Independent releases do not
bypass dependency compatibility.

PR previews include all three packages; stable publishing still selects only
one. The scaffolder's `--version` reports its own version, not the core version
chosen for a generated application.
