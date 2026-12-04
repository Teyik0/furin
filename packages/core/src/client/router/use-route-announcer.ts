import { useEffect, useRef } from "react";

export const ROUTE_ANNOUNCER_ID = "__furin_route_announcer__";

/** Visually hidden, still read by screen readers. */
const HIDDEN_STYLE =
  "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0";

/**
 * Announces client navigations to screen readers through a live region, as
 * Next.js does: the new document title, else the first heading, else the
 * path. The first page and commits that keep the name (a search change on
 * the same page) stay silent. The region exists from mount, since some
 * screen readers ignore a live region created with its content.
 */
export function useRouteAnnouncer(href: string): void {
  const region = useRef<HTMLElement | null>(null);
  const announced = useRef<string | undefined>(undefined);
  useEffect(() => {
    const element = document.createElement("p");
    element.id = ROUTE_ANNOUNCER_ID;
    element.setAttribute("aria-live", "assertive");
    element.setAttribute("role", "alert");
    element.style.cssText = HIDDEN_STYLE;
    document.body.append(element);
    region.current = element;
    return () => {
      element.remove();
      region.current = null;
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `href` marks each committed page; the name is read from the DOM it rendered.
  useEffect(() => {
    const name =
      document.title || document.querySelector("h1")?.textContent || window.location.pathname;
    if (announced.current !== undefined && announced.current !== name && region.current) {
      region.current.textContent = name;
    }
    announced.current = name;
  }, [href]);
}
