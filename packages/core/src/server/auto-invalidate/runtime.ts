import type { Context } from "elysia";
import { serializeInvalidationPaths } from "../../shared/invalidation-header.ts";
import { physicalPath } from "../../shared/prefix.ts";
import {
  callCachePurger,
  consumePendingInvalidations,
  revalidatePath,
  revalidatePathForInstance,
} from "../cache/invalidation.ts";
import { getPageCacheAdapter } from "../cache/page-cache-state.ts";
import { callCacheTagPurger } from "../cache/purger.ts";
import { pathWithoutSearch } from "../cache/route-cache.ts";
import {
  currentInstrumentationRequest,
  emitCacheInvalidated,
} from "../devtools/instrumentation.ts";
import { expireLiveLocales } from "../i18n.ts";
import { allInstances, withInstance } from "../instance.ts";
import { expireSiteData, siteSuffix } from "../site.ts";
import { effectiveResponseStatus } from "../sync/response.ts";
import { getAutoInvalidateRegistry } from "./registry.ts";
import type { InvalidationInput, InvalidationRule } from "./types.ts";

function toRules(input: InvalidationInput): readonly InvalidationRule[] {
  return Array.isArray(input) ? input : [input as InvalidationRule];
}

export function isSuccessfulMutationResponse(
  ctx: Pick<Context, "set"> & {
    responseValue?: unknown;
    response?: unknown;
  }
): boolean {
  const status = effectiveResponseStatus(ctx.responseValue ?? ctx.response, ctx.set);
  return status >= 200 && status < 400;
}

export function appendPendingInvalidationHeader(set: Context["set"]): string[] {
  const pending = consumePendingInvalidations();
  if (pending.length === 0) {
    return [];
  }

  const headerName = "x-furin-revalidate";
  const existing = set.headers[headerName];
  // Entries escape their commas; the size bound applies to the whole header.
  const entries =
    typeof existing === "string" && existing.length > 0
      ? new Set([...existing.split(","), ...pending])
      : pending;
  set.headers[headerName] = serializeInvalidationPaths([...entries]);
  return pending;
}

async function invalidateTagsForInstance(
  instance: ReturnType<typeof allInstances>[number],
  tagList: readonly string[]
): Promise<{ deleted: boolean; purgedPaths: string[] }> {
  let deleted = false;
  const purgedPaths = new Set<string>();
  const logicalPurgedPaths = new Set<string>();
  const pageCache = getPageCacheAdapter(instance);
  const sharedResult =
    pageCache === undefined
      ? undefined
      : await pageCache.invalidate({
          kind: "tags",
          scope: instance.prefix,
          tags: tagList,
        });
  if (sharedResult !== undefined) {
    deleted = sharedResult.invalidated;
  }
  const taggedPaths = new Set([
    ...getAutoInvalidateRegistry(instance).pathsForTags(tagList),
    ...(sharedResult?.paths ?? []),
  ]);
  // Registry paths are LOGICAL (unprefixed); the CDN caches the PHYSICAL
  // request URL, so prefix each with the instance's mount prefix before
  // queueing it for purge — otherwise a mounted app's `/admin/x` stays stale.
  for (const path of taggedPaths) {
    const logicalPath = pathWithoutSearch(path);
    // Shared entries carry every tag their render read: the tag invalidation above reached them.
    // A site's path (`/products#shop-a`) drops that site's entries only.
    const site = siteSuffix(path);
    const result = revalidatePathForInstance(
      instance,
      logicalPath,
      "page",
      false,
      site === "" ? undefined : site
    );
    deleted = result.deleted || deleted;
    purgedPaths.add(physicalPath(instance.prefix, logicalPath));
    logicalPurgedPaths.add(logicalPath);
    for (const purged of result.purgedPaths) {
      purgedPaths.add(physicalPath(instance.prefix, purged));
      logicalPurgedPaths.add(purged);
    }
  }
  if (instance.development) {
    withInstance(instance, () => {
      const request = currentInstrumentationRequest();
      const operationId = request === undefined ? null : request.operationId;
      const requestId = request === undefined ? null : request.requestId;
      emitCacheInvalidated({
        deleted,
        operationId,
        purgedPaths: logicalPurgedPaths.size,
        reason: "tag",
        requestId,
        target: tagList.join(","),
      });
    });
  }
  return { deleted, purgedPaths: [...purgedPaths] };
}

export async function revalidateTag(tags: string | readonly string[]): Promise<boolean> {
  const tagList = typeof tags === "string" ? [tags] : [...tags];
  // Tags are cross-app by design: with several mounted furin instances a
  // shared mutation must be able to invalidate pages rendered by any of them.
  // But each instance's tag-registered paths are evicted from THAT instance's
  // caches only — the cross-app fan-out of `revalidatePath` would also evict
  // a sibling app's unrelated page that merely shares the pathname.
  const instances = allInstances();
  // An i18n or site tag also drops the cached locale list or site data the
  // pages were rendered against.
  await Promise.all([expireLiveLocales(instances, tagList), expireSiteData(instances, tagList)]);
  callCacheTagPurger(instances, tagList);
  const results = await Promise.all(
    instances.map((instance) => invalidateTagsForInstance(instance, tagList))
  );
  // Physical paths go to each runtime's purger; runtimes sharing one purger
  // (e.g. a CDN in front of every mounted app) get a single deduped batch.
  callCachePurger(
    new Map(instances.map((instance, index) => [instance, results[index]?.purgedPaths ?? []]))
  );
  return results.some((result) => result.deleted);
}

export async function runInvalidationRules(input: InvalidationInput): Promise<boolean> {
  const operations = toRules(input).flatMap((rule) => {
    const pending: Promise<boolean>[] = [];
    if ("path" in rule && rule.path) {
      pending.push(revalidatePath(rule.path, rule.type));
    }
    if (rule.tags && rule.tags.length > 0) {
      pending.push(revalidateTag(rule.tags));
    }
    return pending;
  });
  return (await Promise.all(operations)).some(Boolean);
}
