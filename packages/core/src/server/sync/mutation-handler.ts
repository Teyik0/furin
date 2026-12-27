import type { Context, Elysia } from "elysia";
import { elysiaContextClass, wrapMutationHandlers } from "../elysia-internals.ts";

/** Runs a mutation around its handler, which `handle` calls. */
type MutationRunner = (handle: () => unknown) => Promise<unknown>;

const mutationRunners = new WeakMap<Request, MutationRunner>();
const installedApplications = new WeakSet<Elysia>();
const installedContexts = new WeakSet<object>();

export function prepareMutationHandler(
  context: Pick<Context, "request">,
  run: MutationRunner
): void {
  if (!installedContexts.has(context.constructor)) {
    throw new Error(
      "[furin] Install furinSync on the final Elysia application, or mount furin({ sync }), before using mutation routes."
    );
  }
  mutationRunners.set(context.request, run);
}

/**
 * Runs each mutation right around its handler: after authorization, including mounted route
 * plugins, and before the application's own hooks, which may answer first and skip Furin's.
 */
export function installMutationHandlers(app: Elysia): void {
  if (installedApplications.has(app)) {
    return;
  }
  installedApplications.add(app);
  app.decorate("_furinMutationHandlers", true);
  app.wrap((fetch) => {
    installedContexts.add(elysiaContextClass(app));
    return fetch;
  });
  wrapMutationHandlers(app, (handler) => (context) => {
    const handle = () => (typeof handler === "function" ? handler(context) : handler);
    const run = mutationRunners.get(context.request);
    mutationRunners.delete(context.request);
    return run ? run(handle) : handle();
  });
}
