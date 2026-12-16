import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { staticPlugin } from "@elysia/static";
import { type AnyElysia, Elysia, file } from "elysia";
import type { CompileContext, EmbeddedAppData } from "../internal.ts";

const CLIENT_CACHE_CONTROL: string = "public, max-age=31536000, immutable";

function resolveEmbeddedAssetPath(directory: string, requestPath: string): string | null {
  const assetPath = resolve(directory, requestPath);
  const pathFromDirectory = relative(directory, assetPath);
  if (
    pathFromDirectory === "" ||
    pathFromDirectory === ".." ||
    pathFromDirectory.startsWith(`..${sep}`) ||
    isAbsolute(pathFromDirectory)
  ) {
    return null;
  }
  return assetPath;
}

async function loadEmbeddedAsset(
  directory: string,
  requestPath: string
): Promise<ReturnType<typeof Bun.file> | null> {
  const assetPath = resolveEmbeddedAssetPath(directory, requestPath);
  if (assetPath === null) {
    return null;
  }
  const asset = Bun.file(assetPath);
  return (await asset.exists()) ? asset : null;
}

function createEmbeddedAssetsPlugin(embedded: EmbeddedAppData): AnyElysia {
  const { clientDir, publicDir } = embedded;
  if (!publicDir) {
    return new Elysia().get("/_client/*", async ({ params, set, status }) => {
      const asset = await loadEmbeddedAsset(clientDir, params["*"]);
      if (asset === null) {
        return status("Not Found");
      }
      set.headers["cache-control"] = "public, max-age=31536000, immutable";
      return asset;
    });
  }

  return new Elysia()
    .get("/favicon.ico", async ({ status }) => {
      const asset = await loadEmbeddedAsset(publicDir, "favicon.ico");
      return asset ?? status("Not Found");
    })
    .get("/public/*", async ({ params, set, status }) => {
      const asset = await loadEmbeddedAsset(publicDir, params["*"]);
      if (asset === null) {
        return status("Not Found");
      }
      set.headers["cache-control"] = "public, max-age=86400";
      return asset;
    })
    .get("/_client/*", async ({ params, set, status }) => {
      const asset = await loadEmbeddedAsset(clientDir, params["*"]);
      if (asset === null) {
        return status("Not Found");
      }
      set.headers["cache-control"] = "public, max-age=31536000, immutable";
      return asset;
    });
}

export async function createProductionAssetsPlugin(
  ctx: CompileContext,
  embedded: EmbeddedAppData | undefined,
  clientDir: string
): Promise<AnyElysia> {
  if (ctx.adapter?.capabilities.assets === "platform") {
    return new Elysia();
  }
  if (embedded) {
    // @elysia/static scans with Bun.Glob, which cannot open BunFS directories
    // in Bun 1.4.0. Direct file lookup also avoids enumerating assets at startup.
    return createEmbeddedAssetsPlugin(embedded);
  }

  const publicDir = join(dirname(clientDir), "public");
  const favicon = join(publicDir, "favicon.ico");
  const publicAssets = existsSync(publicDir)
    ? new Elysia()
        .get(
          "/favicon.ico",
          existsSync(favicon) ? file(favicon) : ({ status }) => status("Not Found")
        )
        .use(await staticPlugin({ assets: publicDir, prefix: "/public" }))
    : new Elysia();

  return publicAssets.use(
    await staticPlugin({
      assets: clientDir,
      // The plugin writes `directive` verbatim on a 200, over the lowercase header;
      // a 304 only gets `headers`. Both must carry the same single value.
      directive: CLIENT_CACHE_CONTROL as "public",
      headers: { "cache-control": CLIENT_CACHE_CONTROL },
      maxAge: null,
      prefix: "/_client",
    })
  );
}
