/** Id of the JSON script mapping each route pattern to its own stylesheets. */
export const ROUTE_STYLES_ID = "__FURIN_STYLES__";

/**
 * Links the stylesheets of the route `pattern` that the document lacks and
 * resolves once they load (or fail), so a navigation commits styled content.
 */
export function loadRouteStyles(pattern: string): Promise<void> {
  const routeStyles = JSON.parse(
    document.getElementById(ROUTE_STYLES_ID)?.textContent || "{}"
  ) as Record<string, string[]>;
  const linked = new Set(
    Array.from(document.querySelectorAll('link[rel="stylesheet"]'), (link) =>
      link.getAttribute("href")
    )
  );
  const loads = (routeStyles[pattern] ?? [])
    .filter((href) => !linked.has(href))
    .map(
      (href) =>
        new Promise<void>((resolve) => {
          const link = document.createElement("link");
          link.rel = "stylesheet";
          link.crossOrigin = "";
          link.href = href;
          link.onload = () => resolve();
          link.onerror = () => resolve();
          document.head.append(link);
        })
    );
  return Promise.all(loads).then(() => undefined);
}
