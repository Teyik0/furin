import { Elysia } from "elysia";
import { isRequestOrigin } from "./request-origin.ts";

export interface FurinCsrfOptions {
  /** Other sites allowed to send unsafe requests, e.g. `["https://app.example.com"]`. */
  allowedOrigins?: readonly string[];
  /** Return `false` to let a request through unchecked, e.g. a signed webhook. */
  filter?: (request: Request) => boolean;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The check of `furinCsrf()` as a function: a `403` response for a cross-site unsafe request. */
export function createCsrfCheck(
  options: FurinCsrfOptions | undefined
): (request: Request) => Response | undefined {
  const allowedOrigins = new Set(options?.allowedOrigins);
  return (request) => {
    if (SAFE_METHODS.has(request.method) || options?.filter?.(request) === false) {
      return;
    }
    const site = request.headers.get("sec-fetch-site");
    if (site === "same-origin" || site === "none") {
      return;
    }
    const origin = request.headers.get("origin");
    // Browsers send Origin on every unsafe cross-origin request: without either header,
    // the caller is not a browser (curl, a server, a test) and carries no ambient cookie risk.
    if (
      origin === null
        ? site === null
        : isRequestOrigin(request, origin) || allowedOrigins.has(origin)
    ) {
      return;
    }
    return Response.json(
      { code: "FURIN_CROSS_SITE_REQUEST", detail: "Cross-site request refused.", status: 403 },
      { status: 403 }
    );
  };
}

/**
 * `beforeHandle` running the check of `furinCsrf()` on the requests `applies` selects, for
 * Furin's own mutation entry points. Typed as returning nothing: like other transport
 * responses, its refusal is not part of a route's Eden response type.
 */
export function csrfBeforeHandle(
  options: FurinCsrfOptions | false | undefined,
  applies: (request: Request) => boolean
): (context: { request: Request }) => void {
  if (options === false) {
    return () => undefined;
  }
  const check = createCsrfCheck(options);
  return (({ request }: { request: Request }) =>
    applies(request) ? check(request) : undefined) as (context: { request: Request }) => void;
}

/**
 * Refuses unsafe requests (POST, PUT, PATCH, DELETE, ...) sent by another site:
 * `Sec-Fetch-Site` must be `same-origin` or `none`, or `Origin` must be this host or one of
 * `allowedOrigins`. `furinInvalidate()` and `furinSync()` run it by default.
 */
export function furinCsrf(options?: FurinCsrfOptions) {
  const check = createCsrfCheck(options);
  return new Elysia().onRequest(({ request }) => check(request));
}
