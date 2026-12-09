/** Id of the JSON script mapping each route pattern to its own stylesheets. */
export const ROUTE_STYLES_ID = "__FURIN_STYLES__";

/** A `media` no device matches: the stylesheet loads but does not apply. */
const INACTIVE_MEDIA = "not all";

/** How long a navigation waits for its stylesheets; a slower one applies when it arrives. */
const STYLES_TIMEOUT_MS = 3000;

/** Stylesheets linked by a navigation that have not loaded or failed yet. */
const loading = new Map<string, Promise<void>>();

/** Links `href` without applying it; a failed link is dropped so a later visit retries. */
function linkStylesheet(href: string): Promise<void> {
  const load = new Promise<void>((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.crossOrigin = "";
    link.media = INACTIVE_MEDIA;
    link.href = href;
    link.onload = () => resolve();
    link.onerror = () => {
      link.remove();
      resolve();
    };
    document.head.append(link);
  }).finally(() => loading.delete(href));
  loading.set(href, load);
  return load;
}

function readRouteStyles(): Record<string, string[]> {
  return JSON.parse(document.getElementById(ROUTE_STYLES_ID)?.textContent || "{}") as Record<
    string,
    string[]
  >;
}

/**
 * Applies the stylesheets of the route `pattern` (none for `undefined`) and
 * turns off every other route's stylesheet, so route CSS never outlives its route.
 */
export function activateRouteStyles(pattern: string | undefined): void {
  const routeStyles = readRouteStyles();
  const routeHrefs = new Set(Object.values(routeStyles).flat());
  const targetHrefs = new Set(pattern === undefined ? [] : (routeStyles[pattern] ?? []));
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const href = link.getAttribute("href") ?? "";
    if (targetHrefs.has(href)) {
      link.removeAttribute("media");
    } else if (routeHrefs.has(href)) {
      link.media = INACTIVE_MEDIA;
    }
  }
}

/**
 * Loads the stylesheets of the route `pattern` (none for `undefined`) without
 * applying them to the page on screen, and resolves (once they load or fail,
 * or after `STYLES_TIMEOUT_MS`) with the switch to call when the route commits.
 */
export async function prepareRouteStyles(pattern: string | undefined): Promise<() => void> {
  const routeStyles = readRouteStyles();
  const routeHrefs = new Set(Object.values(routeStyles).flat());
  const targetHrefs = new Set(pattern === undefined ? [] : (routeStyles[pattern] ?? []));
  const linked = new Set(
    Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))
      .map((link) => link.getAttribute("href") ?? "")
      .filter((href) => routeHrefs.has(href))
  );
  await Promise.race([
    Promise.all(
      [...targetHrefs].map((href) => (linked.has(href) ? loading.get(href) : linkStylesheet(href)))
    ),
    new Promise((resolve) => setTimeout(resolve, STYLES_TIMEOUT_MS)),
  ]);
  return () => activateRouteStyles(pattern);
}
