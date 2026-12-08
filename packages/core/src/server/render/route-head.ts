import type {
  RuntimeData,
  RuntimePage,
  RuntimeRoute,
} from "../../client/internal/runtime-types.ts";
import { routeSegmentProps } from "../../client/route-element.tsx";
import type { HeadOptions, MetaDescriptor } from "../../client.ts";
import type { SearchParamsInput } from "../../shared/search-params.ts";
import { getLogger } from "../context-logger.ts";
import { i18nOptions, localeAlternates } from "../i18n.ts";
import { currentInstance } from "../instance.ts";
import { SearchReads } from "./search-reads.ts";

type HeadLink = NonNullable<HeadOptions["links"]>[number];

const META_KEYS = ["charSet", "name", "property", "httpEquiv"] as const;

/** Links a document holds once: a deeper segment's replaces its ancestors'. */
const SINGLETON_LINK_RELS = new Set([
  "apple-touch-icon",
  "canonical",
  "icon",
  "manifest",
  "shortcut icon",
]);

function metaKey(meta: MetaDescriptor): string | undefined {
  if ("title" in meta) {
    return "title";
  }
  if ("tagName" in meta && meta.tagName === "link") {
    const { href, rel } = meta;
    return rel === undefined ? undefined : `link:${linkKey({ href: href ?? "", rel })}`;
  }
  const attributes = meta as { [attribute: string]: unknown };
  const key = META_KEYS.find((attribute) => typeof attributes[attribute] === "string");
  return key === undefined ? undefined : `${key}:${String(attributes[key])}`;
}

function linkKey(link: HeadLink): string {
  return SINGLETON_LINK_RELS.has(link.rel) ? link.rel : `${link.rel} ${link.href}`;
}

/**
 * Root → page lists of tags, where a segment drops the tags a deeper segment
 * declares again under the same key. Tags within one segment are never
 * deduplicated, so a page can still list several `og:image`.
 */
function mergeKeyed<Tag>(
  lists: readonly (readonly Tag[])[],
  keyOf: (tag: Tag) => string | undefined
): Tag[] {
  const claimed = new Set<string>();
  const kept: Tag[][] = [];
  for (const tags of lists.toReversed()) {
    kept.unshift(
      tags.filter((tag) => {
        const key = keyOf(tag);
        return key === undefined || !claimed.has(key);
      })
    );
    for (const tag of tags) {
      const key = keyOf(tag);
      if (key !== undefined) {
        claimed.add(key);
      }
    }
  }
  return kept.flat();
}

/** TanStack-style head merge: the deepest segment wins, scripts and styles concatenate. */
function mergeHeads(heads: readonly HeadOptions[]): HeadOptions | undefined {
  // A lone head passes through untouched: pages-only apps render as before.
  if (heads.length <= 1) {
    return heads[0];
  }
  const meta = mergeKeyed(
    heads.map((head) => head.meta ?? []),
    metaKey
  );
  const links = mergeKeyed(
    heads.map((head) => head.links ?? []),
    linkKey
  );
  const scripts = heads.flatMap((head) => head.scripts ?? []);
  const styles = heads.flatMap((head) => head.styles ?? []);
  return {
    ...(links.length > 0 ? { links } : {}),
    ...(meta.length > 0 ? { meta } : {}),
    ...(scripts.length > 0 ? { scripts } : {}),
    ...(styles.length > 0 ? { styles } : {}),
  };
}

export interface RouteHead {
  /** The first `head()` that threw, by segment index; the heads above it still apply. */
  failure: { error: unknown; index: number } | undefined;
  head: HeadOptions | undefined;
  /** The query params the heads read; `undefined`: every param. */
  searchReads: string[] | undefined;
}

/**
 * Runs the `head()` of the first `loadedSegments` segments (the route chain,
 * root first, then the page) and merges them. A segment whose loader failed,
 * and every segment below it, contributes nothing.
 */
export function resolveRouteHead(
  chain: readonly RuntimeRoute[],
  page: RuntimePage | undefined,
  data: RuntimeData,
  loadedSegments: number,
  declared: ReadonlySet<string> | undefined
): RouteHead {
  const reads = new SearchReads(declared);
  const tracked = { ...data, query: reads.track((data.query ?? {}) as SearchParamsInput) };
  const layoutProps = routeSegmentProps(tracked, i18nOptions(currentInstance()) !== undefined);
  const segments = [
    ...chain.map((layout, index) => () => layout.head?.(layoutProps[index] ?? tracked)),
    () => page?.head?.({ ...tracked }),
  ].slice(0, loadedSegments);
  const heads: HeadOptions[] = [];
  for (const [index, segmentHead] of segments.entries()) {
    try {
      const head = segmentHead();
      if (head !== undefined) {
        heads.push(head);
      }
    } catch (error) {
      return { failure: { error, index }, head: mergeHeads(heads), searchReads: reads.list() };
    }
  }
  // A page rendered whole under a locale links its translations.
  const alternates = page === undefined ? [] : localeAlternates();
  if (alternates.length > 0) {
    heads.push({ links: alternates });
  }
  return { failure: undefined, head: mergeHeads(heads), searchReads: reads.list() };
}

/**
 * A failure screen and a navigation data response keep the heads above a
 * `head()` that threw: the throw is a warning on the request log, which keeps
 * the failure's own error.
 */
export function warnHeadFailure(failure: { error: unknown }): void {
  const { error } = failure;
  getLogger().warn(
    `[furin] head() threw: ${error instanceof Error ? error.message : String(error)}`
  );
}
