import { type AnyElysia, Elysia } from "elysia";

/** A layout or page file, mounted at `prefix` under its node. */
export interface ComposedRoute {
  prefix: string;
}

/** A layout and everything it wraps: the shape of `buildRouteTree()`. */
export interface ComposedRouteNode<Route extends ComposedRoute> {
  children: readonly ComposedRouteNode<Route>[];
  layout?: Route | undefined;
  pages: readonly Route[];
  prefix: string;
}

/**
 * A composed route tree served under each locale of `furin({ i18n })`, and
 * without one, where the renderer redirects to the visitor's locale. One
 * static segment per locale, never a param: `GET /:locale/cart` would answer
 * `/api/cart` before an `.all("/api/*")` route, which Elysia tries last.
 */
export function composeUnderLocales(locales: readonly string[], tree: AnyElysia): AnyElysia {
  return locales.reduce<AnyElysia>(
    (parent, locale) =>
      parent.use(new Elysia({ prefix: `/${encodeURIComponent(locale)}` }).use(tree)),
    new Elysia().use(tree)
  );
}

/**
 * The Elysia app of a route tree, for production (called by the generated
 * route registry) and development. Pages and child nodes mount inside their
 * layout's app, so the layout's hooks wrap them; `app` returns `undefined`
 * for a file that serves no route.
 */
export function composeRouteTree<Route extends ComposedRoute>(
  node: ComposedRouteNode<Route>,
  app: (route: Route) => AnyElysia | undefined
): AnyElysia {
  const layout = node.layout && app(node.layout);
  const pages = node.pages.reduce(
    (parent, page) => {
      const pageApp = app(page);
      return pageApp ? parent.use(new Elysia({ prefix: page.prefix }).use(pageApp)) : parent;
    },
    layout ?? new Elysia({ prefix: node.prefix })
  );
  const scope = node.children.reduce(
    (parent, child) => parent.use(composeRouteTree(child, app)),
    pages
  );
  return layout ? new Elysia({ prefix: node.prefix }).use(scope) : scope;
}
