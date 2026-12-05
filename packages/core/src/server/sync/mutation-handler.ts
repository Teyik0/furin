import type { Context, Elysia } from "elysia";
import { elysiaContextClass, wrapMutationHandlers } from "../elysia-internals.ts";

const mutationBeginnings = new WeakMap<Request, () => Promise<Response | undefined>>();
const installedApplications = new WeakSet<Elysia>();
const installedContexts = new WeakSet<object>();

export function prepareMutationHandler(
  context: Pick<Context, "request">,
  begin: () => Promise<Response | undefined>
): void {
  if (!installedContexts.has(context.constructor)) {
    throw new Error(
      "[furin] Install furinSync on the final Elysia application, or mount furin({ sync }), before using mutation routes."
    );
  }
  mutationBeginnings.set(context.request, begin);
}

/** Keep reservation and replay after authorization, including mounted route plugins. */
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
  wrapMutationHandlers(app, (handle) => async (context) => {
    const begin = mutationBeginnings.get(context.request);
    mutationBeginnings.delete(context.request);
    const response = await begin?.();
    if (response !== undefined) {
      return response;
    }
    return typeof handle === "function" ? handle(context) : handle;
  });
}
