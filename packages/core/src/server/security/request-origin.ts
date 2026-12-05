/**
 * Whether `origin` (an `Origin` header) names the host the browser sent this request to.
 * Behind a TLS-terminating proxy, `request.url` is `http:` and its host may be internal, so
 * the host comes from `X-Forwarded-Host`, then `Host`, and the scheme is not compared, as
 * Next.js does for Server Actions. A cross-site page sends `X-Forwarded-Host` only through a
 * CORS preflight the app allows, so `furinCsrf()` asks it only of browsers without `Sec-Fetch-Site`.
 */
export function isRequestOrigin(request: Request, origin: string): boolean {
  if (!URL.canParse(origin)) {
    return false;
  }
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",", 1)[0]?.trim();
  const host = forwardedHost || request.headers.get("host") || new URL(request.url).host;
  return new URL(origin).host === host.toLowerCase();
}
