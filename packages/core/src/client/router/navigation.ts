import { useRouterStore, useTypedNavigation } from "./context.ts";
import type { Navigate } from "./types.ts";

export type { Navigate, NavigateInput } from "./types.ts";

/** Reads only the stable router, so callers do not re-render on navigation. */
export function useNavigate(): Navigate {
  const store = useRouterStore();
  return useTypedNavigation(store.router, store.getCurrentHref).navigate;
}
