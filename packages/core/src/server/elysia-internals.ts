import type { AnyElysia, Context, Elysia } from "elysia";
import { createContext } from "elysia/context";

// Every Elysia private member the core package reads or patches lives here, behind one module
// (@teyik0/furin-electrobun reads `~ext` itself). Elysia is pinned (2.0.0-rc.1);
// tests/architecture/elysia-internals.test.ts fails when one changes shape.

type ElysiaConfig = AnyElysia["~config"];
type RouteHandle = (context: Context) => unknown;

/** The options the app was created with, plus the `serve` options `listen()` records. */
export function elysiaConfig(app: AnyElysia): ElysiaConfig {
  return app["~config"];
}

/** Records `listen()` options the way Elysia does, without opening a socket. */
export function setElysiaServeOptions(app: AnyElysia, serve: NonNullable<ElysiaConfig>["serve"]) {
  app["~config"] = { ...app["~config"], serve };
}

/** Models registered with `.model()`, which response validation resolves by name. */
export function elysiaModels(app: AnyElysia) {
  return app["~ext"]?.models;
}

/** Routes declared on this instance itself, before composition. */
export function elysiaOwnRouteCount(app: AnyElysia): number {
  return app["~routes"].length;
}

/**
 * The Context class of the app's requests. Elysia shares one empty class between apps, and
 * gives an app its own once it has a decoration.
 */
export function elysiaContextClass(app: AnyElysia): object {
  return createContext(app);
}

/**
 * Lets `wrap` replace the handler of every compiled route but GET, HEAD, OPTIONS, WebSocket
 * and mount placeholders, after Elysia's hooks (authorization included) and before the
 * handler. Covers both the precompiled and the dynamic JIT dispatch.
 */
export function wrapMutationHandlers(
  app: Elysia,
  wrap: (handle: RouteHandle | unknown) => RouteHandle
): void {
  const compileHandler = app.handler.bind(app);
  app.handler = (index, immediate, route, aliases, table) => {
    // Passing the complete tuple also preserves the wrapper in Elysia's JIT path.
    const nativeRoute =
      route ??
      (table
        ? ([
            table.method[index],
            table.path[index],
            table.handler[index],
            table.owner[index],
            table.localHook[index],
            table.appHook[index],
            table.inheritedChain[index],
            table.macroScope?.get(index),
          ] as NonNullable<typeof route>)
        : app["~routes"][index]);
    if (
      !nativeRoute ||
      ["GET", "HEAD", "OPTIONS", "WS"].includes(nativeRoute[0]) ||
      // Elysia resolves mount placeholders and rewrites their Request paths during compilation.
      (typeof nativeRoute[2] === "function" && "~mount" in nativeRoute[2])
    ) {
      return compileHandler(index, immediate, route, aliases, table);
    }
    const [method, path, handle, owner, hooks, chain, inherited, macroScope] = nativeRoute;
    return compileHandler(
      index,
      immediate,
      [method, path, wrap(handle), owner, hooks, chain, inherited, macroScope],
      aliases,
      table
    );
  };
  const dispatch = app["~dispatch"].bind(app);
  app["~dispatch"] = (index, context) => {
    // Dynamic JIT routes dispatch directly without calling handler() first.
    app.handler(index, false, undefined, undefined, app["~routeTable"]);
    return dispatch(index, context);
  };
}
