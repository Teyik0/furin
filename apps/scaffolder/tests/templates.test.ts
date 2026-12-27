// biome-ignore-all lint/performance/noAwaitInLoops: template fixture checks are intentionally sequential for clearer assertion context
import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { renderEjsFile } from "../src/engine/renderer";
import type { EjsTemplateVars } from "../src/pipeline/context";

const SCAFFOLDER_ROOT = resolve(import.meta.dir, "..");
const TEMPLATES_DIR = resolve(SCAFFOLDER_ROOT, "templates");
// Loaded by path so Furin's sources stay out of the scaffolder's type-check program.
const ROUTE_TYPES_MODULE = resolve(SCAFFOLDER_ROOT, "../../packages/core/src/build/route-types.ts");
const TOKEN_RE = /\{\{[A-Z_]+\}\}/;
/** Matches strings that are absolute paths (start with / or \). */
const ABSOLUTE_PATH_RE = /^[/\\]/;

// Known binary file extensions — these must not be decoded as text and scanned.
const BINARY_EXTENSIONS = new Set([
  ".ico",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
]);

/** Minimal EJS vars sufficient to render any scaffolder template without errors. */
const MOCK_EJS_VARS: EjsTemplateVars = {
  features: ["tailwind", "shadcn"],
  furinVersion: "0.0.0",
  projectName: "test-app",
  projectNameKebab: "test-app",
  projectNamePascal: "TestApp",
  routeStyle: "tanstack",
  versions: {},
};

interface ManifestFile {
  dest: string;
  kind: "ejs" | "package-json" | "static";
  src?: string;
  style?: "nextjs" | "tanstack";
}

interface TemplateDefinition {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  files: ManifestFile[];
  id: string;
  label: string;
}

interface ManifestRegistry {
  templates: TemplateDefinition[];
  version: number;
}

let registry: ManifestRegistry;

beforeAll(async () => {
  const manifestPath = resolve(TEMPLATES_DIR, "manifest.json");
  const content = await Bun.file(manifestPath).text();
  registry = JSON.parse(content) as ManifestRegistry;
});

describe("manifest.json integrity", () => {
  it("parses manifest.json without errors", () => {
    expect(registry.version).toBe(2);
    expect(Array.isArray(registry.templates)).toBe(true);
  });

  it("contains exactly 2 templates: simple and full", () => {
    const ids = registry.templates.map((t) => t.id);
    expect(ids).toContain("simple");
    expect(ids).toContain("full");
    expect(ids).toHaveLength(2);
  });

  it("ships a default public/favicon.ico for each template", () => {
    for (const template of registry.templates) {
      expect(template.files.some((file) => file.dest === "public/favicon.ico")).toBe(true);
    }
  });

  it("generates package.json from manifest dependencies for each template", () => {
    for (const template of registry.templates) {
      expect(template.files).toContainEqual({
        dest: "package.json",
        kind: "package-json",
      });
      expect(template.dependencies["exact-mirror"]).toBeDefined();
      expect(template.dependencies.typebox).toBeDefined();
      expect(template.dependencies["@sinclair/typebox"]).toBeUndefined();
      expect(template.devDependencies["@biomejs/biome"]).toBeDefined();
      expect(template.devDependencies.ultracite).toBeDefined();
    }
  });
});

describe("template sources", () => {
  it("keep files that every template copies unchanged in shared/", async () => {
    const [first, ...others] = registry.templates;
    if (!first) {
      throw new Error("Missing templates");
    }
    const sourceOf = async (file: ManifestFile | undefined) =>
      file?.src ? await Bun.file(resolve(TEMPLATES_DIR, file.src)).bytes() : null;

    for (const file of first.files) {
      if (!file.src || file.src.startsWith("shared/")) {
        continue;
      }
      const bytes = await sourceOf(file);
      const copies = await Promise.all(
        others.map(async (template) =>
          sourceOf(template.files.find((other) => other.dest === file.dest))
        )
      );
      const identical = copies.every(
        (copy) => copy !== null && bytes !== null && Buffer.from(copy).equals(bytes)
      );
      expect(identical, `${file.dest} is identical in every template`).toBe(false);
    }
  });
});

describe("template files — all src paths exist on disk and stay within roots", () => {
  it("all simple template files exist and are in-bounds", async () => {
    const simpleTemplate = registry.templates.find((t) => t.id === "simple");
    expect(simpleTemplate).toBeDefined();
    if (!simpleTemplate) {
      throw new Error("Missing simple template");
    }

    for (const file of simpleTemplate.files) {
      if (file.kind === "package-json") {
        expect(file.src, `package-json files must be generated without src: ${file.dest}`).toBe(
          undefined
        );
        continue;
      }

      if (!file.src) {
        throw new Error(`Missing src for ${file.dest}`);
      }

      // src itself must not be an absolute path before resolution
      expect(file.src, `src must not be absolute: ${file.src}`).not.toMatch(ABSOLUTE_PATH_RE);

      // src must resolve inside TEMPLATES_DIR
      const absoluteSrc = resolve(TEMPLATES_DIR, file.src);
      const relSrc = relative(TEMPLATES_DIR, absoluteSrc);
      expect(relSrc.startsWith(".."), `src escapes templates/: ${file.src}`).toBe(false);

      // dest itself must not be an absolute path
      expect(file.dest, `dest must not be absolute: ${file.dest}`).not.toMatch(ABSOLUTE_PATH_RE);

      // dest must not escape the project root (no leading ..)
      const relDest = relative("/", resolve("/", file.dest));
      expect(relDest.startsWith(".."), `dest escapes project root: ${file.dest}`).toBe(false);

      const exists = await Bun.file(absoluteSrc).exists();
      expect(exists, `Missing: templates/${file.src}`).toBe(true);
    }
  });

  it("all full template files exist and are in-bounds", async () => {
    const fullTemplate = registry.templates.find((t) => t.id === "full");
    expect(fullTemplate).toBeDefined();
    if (!fullTemplate) {
      throw new Error("Missing full template");
    }

    for (const file of fullTemplate.files) {
      if (file.kind === "package-json") {
        expect(file.src, `package-json files must be generated without src: ${file.dest}`).toBe(
          undefined
        );
        continue;
      }

      if (!file.src) {
        throw new Error(`Missing src for ${file.dest}`);
      }

      // src itself must not be an absolute path before resolution
      expect(file.src, `src must not be absolute: ${file.src}`).not.toMatch(ABSOLUTE_PATH_RE);

      const absoluteSrc = resolve(TEMPLATES_DIR, file.src);
      const relSrc = relative(TEMPLATES_DIR, absoluteSrc);
      expect(relSrc.startsWith(".."), `src escapes templates/: ${file.src}`).toBe(false);

      // dest itself must not be an absolute path
      expect(file.dest, `dest must not be absolute: ${file.dest}`).not.toMatch(ABSOLUTE_PATH_RE);

      const relDest = relative("/", resolve("/", file.dest));
      expect(relDest.startsWith(".."), `dest escapes project root: ${file.dest}`).toBe(false);

      const exists = await Bun.file(absoluteSrc).exists();
      expect(exists, `Missing: templates/${file.src}`).toBe(true);
    }
  });
});

describe("EJS files render without errors and leave no raw tags", () => {
  it("every .ejs file renders cleanly with mock vars", async () => {
    for (const template of registry.templates) {
      for (const file of template.files) {
        if (file.kind !== "ejs") {
          continue;
        }
        if (!file.src) {
          throw new Error(`Missing src for ${file.dest}`);
        }
        const absolutePath = resolve(TEMPLATES_DIR, file.src);
        const rendered = await renderEjsFile(absolutePath, MOCK_EJS_VARS);
        expect(rendered, `Leftover EJS open-tag in ${file.src} after rendering`).not.toContain(
          "<%"
        );
        expect(rendered, `Leftover EJS close-tag in ${file.src} after rendering`).not.toContain(
          "%>"
        );
      }
    }
  });
});

describe("generated Biome config", () => {
  it("does not disable sorted assists for the removed object route API", async () => {
    for (const template of registry.templates) {
      const biomeFile = template.files.find((file) => file.dest === "biome.jsonc");
      expect(biomeFile).toBeDefined();
      if (!biomeFile?.src) {
        throw new Error(`Missing biome.jsonc template for ${template.id}`);
      }

      const rendered = await renderEjsFile(resolve(TEMPLATES_DIR, biomeFile.src), MOCK_EJS_VARS);
      const config = Bun.JSONC.parse(rendered) as {
        assist?: { actions?: { source?: { [name: string]: unknown } } };
      };

      expect(config.assist?.actions?.source?.useSortedKeys).toBeUndefined();
      expect(config.assist?.actions?.source?.useSortedProperties).toBeUndefined();
    }
  });
});

describe("generated Bun config", () => {
  it("does not install peer dependencies that can shadow the global Bun binary", async () => {
    for (const template of registry.templates) {
      const bunfigFile = template.files.find((file) => file.dest === "bunfig.toml");
      expect(bunfigFile).toBeDefined();
      if (!bunfigFile?.src) {
        throw new Error(`Missing bunfig.toml template for ${template.id}`);
      }

      const rendered = await renderEjsFile(resolve(TEMPLATES_DIR, bunfigFile.src), MOCK_EJS_VARS);

      expect(rendered).toContain("[install]");
      expect(rendered).toContain("peer = false");
    }
  });
});

describe("static files — no EJS-like tokens", () => {
  it("static files do not contain raw {{TOKEN}} strings", async () => {
    for (const template of registry.templates) {
      for (const file of template.files) {
        if (file.kind !== "static") {
          continue;
        }
        if (!file.src) {
          throw new Error(`Missing src for ${file.dest}`);
        }
        // Skip binary files — decoding them as UTF-8 text is incorrect and
        // the TOKEN_RE pattern cannot meaningfully appear in binary data.
        if (BINARY_EXTENSIONS.has(extname(file.src).toLowerCase())) {
          continue;
        }
        const absolutePath = resolve(TEMPLATES_DIR, file.src);
        const fileContent = await Bun.file(absolutePath).text();
        const hasTokens = TOKEN_RE.test(fileContent);
        expect(hasTokens, `Unexpected {{TOKEN}} in static file ${file.src}`).toBe(false);
      }
    }
  });
});

describe("Furin page templates", () => {
  it("declare loader before the page terminal so loader data remains inferred", async () => {
    for (const template of registry.templates) {
      const pageFile = template.files.find((file) => file.dest === "src/routes/index.tsx");
      expect(pageFile).toBeDefined();
      if (!pageFile?.src) {
        throw new Error(`Missing index page template for ${template.id}`);
      }

      const page = await Bun.file(resolve(TEMPLATES_DIR, pageFile.src)).text();

      expect(page.indexOf(".loader(")).toBeGreaterThanOrEqual(0);
      expect(page.indexOf(".page(")).toBeGreaterThan(page.indexOf(".loader("));
      expect(page).toContain(".page(({");
      expect(page).not.toContain(".page(({ data");
    }
  });

  it("call the shared service from the loader instead of fetching their own API", async () => {
    for (const template of registry.templates) {
      const pageFile = template.files.find((file) => file.dest === "src/routes/index.tsx");
      if (!pageFile?.src) {
        throw new Error(`Missing index page template for ${template.id}`);
      }

      const page = await Bun.file(resolve(TEMPLATES_DIR, pageFile.src)).text();

      expect(page, template.id).toContain("getHelloPayload()");
      expect(page, template.id).not.toContain("await fetch(");
    }
  });
});

describe("root route", () => {
  it("declares app-wide error and not-found boundaries before the layout", async () => {
    for (const template of registry.templates) {
      const rootFile = template.files.find((file) => file.dest === "src/routes/__root.tsx");
      if (!rootFile?.src) {
        throw new Error(`Missing root route template for ${template.id}`);
      }

      const root = await Bun.file(resolve(TEMPLATES_DIR, rootFile.src)).text();

      expect(root.indexOf(".error("), template.id).toBeGreaterThanOrEqual(0);
      expect(root.indexOf(".notFound("), template.id).toBeGreaterThanOrEqual(0);
      expect(root.indexOf(".layout("), template.id).toBeGreaterThan(root.indexOf(".error("));
      expect(root.indexOf(".layout("), template.id).toBeGreaterThan(root.indexOf(".notFound("));
    }
  });
});

describe("routing styles", () => {
  it("generate the root layout and index page of each style from the same sources", () => {
    for (const template of registry.templates) {
      const sourcesOf = (style: "nextjs" | "tanstack") =>
        Object.fromEntries(
          template.files.filter((file) => file.style === style).map((file) => [file.dest, file.src])
        );
      const tanstack = sourcesOf("tanstack");
      const nextjs = sourcesOf("nextjs");
      expect(tanstack["src/routes/__root.tsx"], template.id).toBe(nextjs["src/app/layout.tsx"]);
      expect(tanstack["src/routes/index.tsx"], template.id).toBe(nextjs["src/app/page.tsx"]);
    }
  });

  it("pass the chosen style to furin()", async () => {
    for (const template of registry.templates) {
      const serverFile = template.files.find((file) => file.dest === "src/server.ts");
      if (!serverFile?.src) {
        throw new Error(`Missing server template for ${template.id}`);
      }
      for (const routeStyle of ["nextjs", "tanstack"] as const) {
        const server = await renderEjsFile(resolve(TEMPLATES_DIR, serverFile.src), {
          ...MOCK_EJS_VARS,
          routeStyle,
        });
        expect(server, template.id).toContain(`style: "${routeStyle}"`);
      }
    }
  });
});

describe("generated furin-env.d.ts", () => {
  // Keeps the scaffolded file identical to what `furin` writes on the first dev
  // run, so a new project type-checks before it is ever started.
  it("matches the route types Furin generates for the template pages", async () => {
    const { writeRouteTypes } = (await import(ROUTE_TYPES_MODULE)) as {
      writeRouteTypes: (routes: { path: string; pattern: string }[], projectRoot: string) => void;
    };
    for (const [routeStyle, indexPage] of [
      ["tanstack", "src/routes/index.tsx"],
      ["nextjs", "src/app/page.tsx"],
    ] as const) {
      const projectRoot = mkdtempSync(join(tmpdir(), "create-furin-route-types-"));
      try {
        writeRouteTypes([{ path: join(projectRoot, indexPage), pattern: "/" }], projectRoot);
        const expected = readFileSync(join(projectRoot, "furin-env.d.ts"), "utf8");

        for (const template of registry.templates) {
          const envFile = template.files.find((file) => file.dest === "furin-env.d.ts");
          if (!envFile?.src) {
            throw new Error(`Missing furin-env.d.ts template for ${template.id}`);
          }
          const rendered = await renderEjsFile(resolve(TEMPLATES_DIR, envFile.src), {
            ...MOCK_EJS_VARS,
            routeStyle,
          });
          expect(
            rendered,
            `${template.id} ${routeStyle} furin-env.d.ts drifted from writeRouteTypes()`
          ).toBe(expected);
        }
      } finally {
        rmSync(projectRoot, { force: true, recursive: true });
      }
    }
  });
});

describe("generated README", () => {
  it("documents commands, config ownership, type generation and deployment", async () => {
    for (const template of registry.templates) {
      const readmeFile = template.files.find((file) => file.dest === "README.md");
      if (!readmeFile?.src) {
        throw new Error(`Missing README.md template for ${template.id}`);
      }
      const readme = await renderEjsFile(resolve(TEMPLATES_DIR, readmeFile.src), MOCK_EJS_VARS);

      expect(readme, template.id).toStartWith("# test-app\n");
      for (const topic of [
        "bun dev",
        "bun run build",
        "bun test",
        "bunfig.toml",
        "furin.config.ts",
        "furin-env.d.ts",
        "--target vercel",
      ]) {
        expect(readme, `${template.id} README mentions ${topic}`).toContain(topic);
      }
    }
  });
});

describe("generated server entry", () => {
  // The Vercel adapter imports the server entry: it needs the app as default
  // export and must not start a listener when imported.
  it("exports the app and only listens when run directly", async () => {
    for (const template of registry.templates) {
      const serverFile = template.files.find((file) => file.dest === "src/server.ts");
      if (!serverFile?.src) {
        throw new Error(`Missing src/server.ts template for ${template.id}`);
      }
      const rendered = await renderEjsFile(resolve(TEMPLATES_DIR, serverFile.src), MOCK_EJS_VARS);
      const { exports } = new Bun.Transpiler({ loader: "ts" }).scan(rendered);
      const [beforeGuard, guarded] = rendered.split("if (import.meta.main) {");

      expect(exports, template.id).toContain("default");
      expect(beforeGuard, template.id).not.toContain(".listen(");
      expect(guarded, template.id).toContain(".listen(");
    }
  });
});

describe("full template UI files", () => {
  it("sets a safe default button type", async () => {
    const src = resolve(TEMPLATES_DIR, "full/src/components/ui/button.tsx");
    const raw = await Bun.file(src).text();
    expect(raw).toContain('type: type ?? "button"');
  });
});
