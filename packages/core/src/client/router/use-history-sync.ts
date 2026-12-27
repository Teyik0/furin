import { useEffect, useLayoutEffect } from "react";
import { restoreScrollPosition } from "./history.ts";
import { decodeHashFragment } from "./link-utils.ts";
import type { NavigationController, NavigationSnapshot } from "./navigation-controller.ts";

/**
 * Connects the controller to browser history: keys the initial entry, renders
 * back/forward navigations, and applies each commit's scroll instruction
 * right after React renders it.
 */
export function useHistorySync(
  controller: NavigationController,
  navigation: NavigationSnapshot
): void {
  // The router restores scroll while it renders the pages; the browser does across documents.
  useEffect(() => {
    controller.adoptHistoryEntry();
    window.addEventListener("pagehide", controller.leaveDocument);
    window.addEventListener("pageshow", controller.returnToDocument);
    return () => {
      window.removeEventListener("pagehide", controller.leaveDocument);
      window.removeEventListener("pageshow", controller.returnToDocument);
    };
  }, [controller]);

  // Render-synchronous scroll restoration, after every committed snapshot.
  useLayoutEffect(() => {
    const instruction = controller.takeScrollInstruction();
    if (!instruction) {
      return;
    }

    if (instruction.type === "restore") {
      restoreScrollPosition(instruction.key);
      return;
    }

    const destUrl = new URL(instruction.href, window.location.origin);
    if (destUrl.hash) {
      const id = decodeHashFragment(destUrl.hash.slice(1));
      const element = document.getElementById(id);
      if (element) {
        element.scrollIntoView({ behavior: "instant", block: "start" });
      }
    } else {
      window.scrollTo({ behavior: "instant", top: 0 });
    }
  }, [controller, navigation]);

  // Handle browser back/forward
  useEffect(() => {
    window.addEventListener("popstate", controller.popState);
    return () => window.removeEventListener("popstate", controller.popState);
  }, [controller]);
}
