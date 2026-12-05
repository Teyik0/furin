/**
 * Whether `origin` (an `Origin` header) names the host the browser sent this request to.
 * Behind a TLS-terminating proxy, `request.url` is `http:` and its host may be internal, so
 * the host comes from `X-Forwarded-Host`, then `Host`, and the scheme is not compared, as
 * Next.js does for Server Actions. Cross-site browser requests cannot set either header.
 */
export function isRequestOrigin(request: Request, origin: string): boolean {
  if (!URL.canParse(origin)) {
    return false;
  }
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",", 1)[0]?.trim();
  const host = forwardedHost || request.headers.get("host") || new URL(request.url).host;
  return new URL(origin).host === host.toLowerCase();
}
