import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { migrate } from "../../src/cli/migrate.ts";
import { scanRouteManifest } from "../../src/plugin/route-manifest.ts";

const FIXTURE = join(import.meta.dir, "../fixtures/migrate-legacy");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function copyFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "furin-migrate-"));
  roots.push(root);
  cpSync(FIXTURE, root, { recursive: true });
  return root;
}

function tree(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(directory.length + 1)
        .replaceAll("\\", "/")
    )
    .toSorted();
}

function writeTree(files: { [path: string]: string }): string {
  const root = mkdtempSync(join(tmpdir(), "furin-migrate-"));
  roots.push(root);
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

const page = (id: string): string =>
  `import { defineRoute } from "@teyik0/furin";\nexport const route = defineRoute(${JSON.stringify(id)}).page(() => null);\n`;

function git(root: string, args: string[]): string {
  const { GIT_DIR: _dir, GIT_INDEX_FILE: _index, GIT_WORK_TREE: _workTree, ...env } = process.env;
  const result = Bun.spawnSync(["git", ...args], { cwd: root, env, stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  return result.stdout.toString();
}

function commitFixture(root: string): void {
  git(root, ["init", "--quiet"]);
  git(root, ["add", "."]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "0.8"]);
}

const read = (root: string, path: string): string =>
  readFileSync(join(root, "src/pages", path), "utf8");

test("migrates the Furin 0.8 convention to the Next.js style", () => {
  const root = copyFixture();

  migrate({ cwd: root, dryRun: false, force: false, pagesDir: "src/pages", style: "nextjs" });

  expect(tree(join(root, "src/pages"))).toEqual([
    "(marketing)/layout.tsx",
    "(marketing)/pricing/page.tsx",
    "_hero.tsx",
    "about/page.tsx",
    "docs/[...slug]/page.tsx",
    "error.tsx",
    "layout.tsx",
    "legacy.tsx",
    "page.tsx",
    "personnes/[id]/edit/page.tsx",
    "personnes/[id]/page.tsx",
    "personnes/_card.tsx",
    "personnes/layout.tsx",
    "personnes/page.tsx",
  ]);
  expect(read(root, "about/page.tsx")).toContain('defineRoute("/about/")');
  expect(read(root, "about/page.tsx")).toContain('from "../_hero"');
  expect(read(root, "page.tsx")).toContain('from "./_hero"');
  expect(read(root, "personnes/[id]/page.tsx")).toContain('defineRoute("/personnes/$id/")');
  expect(read(root, "personnes/[id]/page.tsx")).toContain('from "../_card"');
  expect(read(root, "personnes/[id]/edit/page.tsx")).toContain('from "../../_card"');
  expect(read(root, "personnes/[id]/edit/page.tsx")).toContain('from "../page"');
  expect(read(root, "personnes/layout.tsx")).toContain('defineRoute("/personnes")');
  expect(read(root, "layout.tsx")).toContain("defineRootRoute()");
  expect(read(root, "legacy.tsx")).toContain("defineRoute(ID)");

  // The manual step for error.tsx done, the tree is a valid Next.js app.
  rmSync(join(root, "src/pages/error.tsx"));
  const manifest = scanRouteManifest({
    pagesDir: join(root, "src/pages"),
    prefix: "",
    style: "nextjs",
  });
  expect(Object.fromEntries(manifest.routes.map((route) => [route.id, route.kind]))).toEqual({
    "/": "page",
    "/(marketing)": "layout",
    "/(marketing)/pricing/": "page",
    "/about/": "page",
    "/docs/$": "page",
    "/personnes": "layout",
    "/personnes/": "page",
    "/personnes/$id/": "page",
    "/personnes/$id/edit/": "page",
  });
});

test("reports what it cannot convert, with the manual step", () => {
  const root = copyFixture();

  const report = migrate({
    cwd: root,
    dryRun: false,
    force: false,
    pagesDir: "src/pages",
    style: "nextjs",
  });

  expect(report.manual).toEqual([
    {
      file: "src/pages/legacy.tsx",
      reason: "its defineRoute id is not a string literal",
      step: 'move it to src/pages/legacy/page.tsx and write defineRoute("/legacy/")',
    },
    {
      file: "src/pages/docs/[...slug]/page.tsx",
      reason: 'a catch-all param is read as params._splat instead of params["*"]',
      step: "rename it in the params schema, loader, staticParams() and <Link params>",
    },
    {
      file: "src/pages/error.tsx",
      reason: "boundary files are route methods now",
      step: "declare .error() with this file's component on src/pages/layout.tsx, then delete it",
    },
    {
      file: "src/components/person-link.tsx",
      reason: 'it names the Furin 0.8 id "/personnes/[id]"',
      step: 'use "/personnes/$id/"',
    },
  ]);
  expect(readFileSync(join(root, "src/pages/legacy.tsx"), "utf8")).toContain("defineRoute(ID)");
});

test("migrates the Furin 0.8 convention to the TanStack style", () => {
  const root = copyFixture();

  const report = migrate({
    cwd: root,
    dryRun: false,
    force: false,
    pagesDir: "src/pages",
    style: "tanstack",
  });

  expect(tree(join(root, "src/pages"))).toEqual([
    "(marketing)/pricing.tsx",
    "(marketing)/route.tsx",
    "__root.tsx",
    "_hero.tsx",
    "about.tsx",
    "docs/$.tsx",
    "error.tsx",
    "index.tsx",
    "legacy.tsx",
    "personnes/$id/edit.tsx",
    "personnes/$id/index.tsx",
    "personnes/_card.tsx",
    "personnes/index.tsx",
    "personnes/route.tsx",
  ]);
  expect(read(root, "personnes/$id/index.tsx")).toContain('defineRoute("/personnes/$id/")');
  expect(read(root, "personnes/$id/index.tsx")).toContain('from "../_card"');
  expect(read(root, "personnes/$id/edit.tsx")).toContain('defineRoute("/personnes/$id/edit")');
  expect(read(root, "personnes/$id/edit.tsx")).toContain('from "../_card"');
  expect(read(root, "personnes/$id/edit.tsx")).toContain('from "./index"');
  expect(read(root, "personnes/index.tsx")).toContain('defineRoute("/personnes/")');
  expect(read(root, "about.tsx")).toContain('defineRoute("/about")');
  expect(report.manual.filter((step) => step.file.includes("_"))).toEqual([
    {
      file: "src/pages/_hero.tsx",
      reason: "TanStack reads a _-prefixed file as a pathless layout",
      step: "rename it with a - prefix (-hero.tsx) and update its imports, or move it out of the pages directory",
    },
    {
      file: "src/pages/personnes/_card.tsx",
      reason: "TanStack reads a _-prefixed file as a pathless layout",
      step: "rename it with a - prefix (-card.tsx) and update its imports, or move it out of the pages directory",
    },
  ]);

  const pagesDir = join(root, "src/pages");
  const ids = scanRouteManifest({ pagesDir, prefix: "", style: "tanstack" }).routes.map((route) => [
    route.sourcePath.slice(pagesDir.length + 1),
    route.id,
  ]);
  expect(ids).toEqual(
    expect.arrayContaining([
      ["(marketing)/pricing.tsx", "/(marketing)/pricing"],
      ["(marketing)/route.tsx", "/(marketing)"],
      ["about.tsx", "/about"],
      ["docs/$.tsx", "/docs/$"],
      ["index.tsx", "/"],
      ["personnes/$id/edit.tsx", "/personnes/$id/edit"],
      ["personnes/$id/index.tsx", "/personnes/$id/"],
      ["personnes/index.tsx", "/personnes/"],
      ["personnes/route.tsx", "/personnes"],
    ])
  );
});

test("--dry-run plans the same migration and changes nothing", () => {
  const root = copyFixture();
  const before = tree(root).map((path) => [path, readFileSync(join(root, path), "utf8")]);

  const planned = migrate({
    cwd: root,
    dryRun: true,
    force: false,
    pagesDir: "src/pages",
    style: "nextjs",
  });

  expect(tree(root).map((path) => [path, readFileSync(join(root, path), "utf8")])).toEqual(before);
  expect(planned.renames).toContainEqual({
    from: "src/pages/personnes/[id].tsx",
    to: "src/pages/personnes/[id]/page.tsx",
  });
  expect(planned.ids).toContainEqual({
    file: "src/pages/personnes/[id]/page.tsx",
    from: "/personnes/[id]",
    to: "/personnes/$id/",
  });
  expect(planned.imports).toContainEqual({
    file: "src/pages/personnes/[id]/edit/page.tsx",
    from: "../[id]",
    to: "../page",
  });
  const applied = migrate({
    cwd: root,
    dryRun: false,
    force: false,
    pagesDir: "src/pages",
    style: "nextjs",
  });
  expect(applied).toEqual(planned);
});

test("running it again on the migrated tree changes nothing", () => {
  for (const style of ["nextjs", "tanstack"] as const) {
    const root = copyFixture();
    const options = { cwd: root, dryRun: false, force: false, pagesDir: "src/pages", style };
    const first = migrate(options);
    const migrated = tree(root).map((path) => [path, readFileSync(join(root, path), "utf8")]);

    const second = migrate(options);

    expect(tree(root).map((path) => [path, readFileSync(join(root, path), "utf8")])).toEqual(
      migrated
    );
    expect(second.renames).toEqual([]);
    expect(second.ids).toEqual([]);
    expect(second.imports).toEqual([]);
    // Still pending: the boundary file and the private modules.
    expect(second.manual.length).toBeGreaterThan(0);
    expect(first.renames.length).toBeGreaterThan(0);
  }
});

test("refuses a dirty git work tree unless forced, and renames through git mv", async () => {
  const root = copyFixture();
  commitFixture(root);
  await Bun.write(join(root, "src/pages/_hero.tsx"), "export const Hero = () => null;\n");
  const options = {
    cwd: root,
    dryRun: false,
    force: false,
    pagesDir: "src/pages",
    style: "nextjs",
  };

  expect(() => migrate({ ...options, style: "nextjs" })).toThrow(
    "has uncommitted changes: commit or stash them so you can review and revert the migration, or pass --force"
  );
  expect(tree(join(root, "src/pages"))).toContain("about.tsx");

  git(root, ["checkout", "--", "."]);
  migrate({ ...options, style: "nextjs" });

  expect(git(root, ["status", "--porcelain"])).toContain(
    "RM src/pages/personnes/[id].tsx -> src/pages/personnes/[id]/page.tsx"
  );

  git(root, ["reset", "--quiet", "--hard"]);
  await Bun.write(join(root, "src/pages/_hero.tsx"), "export const Hero = () => null;\n");
  migrate({ ...options, force: true, style: "nextjs" });
  expect(tree(join(root, "src/pages"))).toContain("about/page.tsx");
});

test("a failed git add still finishes the migration and says what to stage", () => {
  const root = copyFixture();
  commitFixture(root);
  // Another git process holds the index.
  writeFileSync(join(root, ".git/index.lock"), "");

  expect(() =>
    migrate({ cwd: root, dryRun: false, force: false, pagesDir: "src/pages", style: "nextjs" })
  ).toThrow("git add failed");

  expect(read(root, "about/page.tsx")).toContain('defineRoute("/about/")');
  expect(read(root, "about/page.tsx")).toContain('from "../_hero"');
});

test("leaves a file whose target path is taken", () => {
  const root = writeTree({
    "src/pages/$id.tsx": page("/$id"),
    "src/pages/[id].tsx": page("/[id]"),
    "src/pages/__root.tsx": "export const stray = true;\n",
    "src/pages/root.tsx": "export const route = defineRootRoute();\n",
  });

  const report = migrate({
    cwd: root,
    dryRun: false,
    force: false,
    pagesDir: "src/pages",
    style: "tanstack",
  });

  expect(tree(join(root, "src/pages"))).toEqual(["$id.tsx", "[id].tsx", "__root.tsx", "root.tsx"]);
  expect(report.manual).toEqual(
    expect.arrayContaining([
      {
        file: "src/pages/[id].tsx",
        reason: "its tanstack path src/pages/$id.tsx is taken",
        step: "move or rename src/pages/$id.tsx, then run furin migrate again",
      },
      {
        file: "src/pages/root.tsx",
        reason: "its tanstack path src/pages/__root.tsx is taken",
        step: "move or rename src/pages/__root.tsx, then run furin migrate again",
      },
    ])
  );
});

test("leaves a file the target style would serve at another URL", () => {
  const root = writeTree({
    "src/pages/-draft.tsx": page("/-draft"),
    "src/pages/[id].tsx": page("/[id]"),
    "src/pages/release.notes.tsx": page("/release.notes"),
  });

  const report = migrate({
    cwd: root,
    dryRun: false,
    force: false,
    pagesDir: "src/pages",
    style: "tanstack",
  });

  expect(tree(join(root, "src/pages"))).toEqual(["$id.tsx", "-draft.tsx", "release.notes.tsx"]);
  expect(report.manual).toEqual([
    {
      file: "src/pages/-draft.tsx",
      reason: "tanstack would not serve it as a route (Furin 0.8 served a page at /-draft)",
      step: "rename it by hand",
    },
    {
      file: "src/pages/release.notes.tsx",
      reason:
        "tanstack would serve it as a page at /release/notes (Furin 0.8 served a page at /release.notes)",
      step: "rename it by hand",
    },
  ]);
});

test("keeps the app prefix the 0.8 ids carry", () => {
  const root = writeTree({
    "src/admin/index.tsx": page("/admin"),
    "src/admin/users/[id].tsx": page("/admin/users/[id]"),
  });

  const report = migrate({
    cwd: root,
    dryRun: false,
    force: false,
    pagesDir: "src/admin",
    style: "nextjs",
  });

  expect(report.ids).toEqual([
    { file: "src/admin/page.tsx", from: "/admin", to: "/admin/" },
    { file: "src/admin/users/[id]/page.tsx", from: "/admin/users/[id]", to: "/admin/users/$id/" },
  ]);
  expect(report.manual).toEqual([]);
});

test("furin migrate --dry-run prints the plan and the manual steps", () => {
  const root = copyFixture();

  const result = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "../../src/cli/index.ts"),
      "migrate",
      "--style",
      "nextjs",
      "--dry-run",
    ],
    { cwd: root, stderr: "pipe" }
  );

  expect(result.exitCode).toBe(0);
  const output = result.stdout.toString();
  expect(output).toContain("Would rename 10 files");
  expect(output).toContain("src/pages/personnes/[id].tsx → src/pages/personnes/[id]/page.tsx");
  expect(output).toContain(
    'src/pages/personnes/[id]/page.tsx: "/personnes/[id]" → "/personnes/$id/"'
  );
  expect(output).toContain("4 manual steps");
  expect(output).toContain("src/components/person-link.tsx");
  expect(output).toContain("Dry run: nothing was changed.");
  expect(tree(join(root, "src/pages"))).toContain("personnes/[id].tsx");
});

test("furin migrate requires a target style", () => {
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../../src/cli/index.ts"), "migrate"],
    { cwd: copyFixture(), stderr: "pipe" }
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("--style nextjs|tanstack");
});

test("names the pages directory it cannot find", () => {
  const root = writeTree({ "src/app/page.tsx": page("/") });

  expect(() =>
    migrate({ cwd: root, dryRun: true, force: false, pagesDir: "src/pages", style: "nextjs" })
  ).toThrow("[furin] src/pages not found: pass the Furin 0.8 pages directory with --pagesDir.");
});
