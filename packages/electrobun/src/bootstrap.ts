import { timingSafeEqual } from "node:crypto";

/** The one session bootstrap of every mode: packaged windows, desktop development and `--web`. */

const PREFIX = "/.furin/desktop/";

/** A bootstrap capability URL, which a page must never hand to another application. */
export function isBootstrapUrl(url: URL): boolean {
  return url.pathname.startsWith(PREFIX);
}
const LIFETIME = 60_000;
/** A system-browser session ends after this much inactivity, and always when the app quits. */
const BROWSER_IDLE = 30 * 60_000;
export const LOOPBACK =
  /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u;
export const FORWARDED = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"];

export interface DesktopSession {
  name: string;
  value: string;
}

/**
 * `window` grants the native window's own credential. `browser` grants a separate one, so the
 * window's cookie never leaves the webview.
 */
export type BootstrapAudience = "window" | "browser";

interface Token {
  audience: BootstrapAudience;
  destination: string;
  issued: number;
  nonce: string;
}

/** The local destination of a listener: wildcard addresses map to their loopback address. */
export function localOrigin(listener: URL): string {
  const url = new URL(listener);
  if (url.hostname === "0.0.0.0") {
    url.hostname = "127.0.0.1";
  } else if (url.hostname === "[::]") {
    url.hostname = "[::1]";
  }
  return url.origin;
}

function sign(key: string, payload: string): string {
  return new Bun.CryptoHasher("sha256", key).update(payload).digest("base64url");
}

/** Stateless, so the development shell can mint with the key it received over its channel. */
export function issueBootstrap(
  key: string,
  origin: string,
  destination: URL,
  audience: BootstrapAudience
): string {
  if (destination.origin !== origin || destination.username || destination.password) {
    throw new Error("Desktop window destination must use the app origin.");
  }
  const token: Token = {
    audience,
    destination: destination.href,
    issued: Date.now(),
    nonce: crypto.randomUUID(),
  };
  const payload = Buffer.from(JSON.stringify(token)).toString("base64url");
  return `${origin}${PREFIX}${payload}.${sign(key, payload)}`;
}

function forbidden(): Response {
  return new Response("Forbidden", { status: 403 });
}

/** Redeems tokens on the app origin and authenticates the sessions they granted. */
export function createBootstrap(key: string, origin: () => string) {
  const session: DesktopSession = {
    name: `furin_desktop_${crypto.randomUUID().replaceAll("-", "")}`,
    value: crypto.randomUUID(),
  };
  const spent = new Map<string, number>();
  // Browser session value to its last use.
  const browsers = new Map<string, number>();
  let closed = false;
  const secure = () => (origin().startsWith("https:") ? "; Secure" : "");
  const authenticates = (request: Request) => {
    const now = Date.now();
    for (const part of request.headers.get("cookie")?.split(";") ?? []) {
      const [name, value = ""] = part.trim().split("=");
      if (name !== session.name) {
        continue;
      }
      if (value === session.value) {
        return true;
      }
      const used = browsers.get(value);
      if (used !== undefined && now - used <= BROWSER_IDLE) {
        browsers.set(value, now);
        return true;
      }
      browsers.delete(value);
    }
    return false;
  };
  return {
    session,
    cookie: `${session.name}=${session.value}`,
    issue: (destination: URL, audience: BootstrapAudience) =>
      issueBootstrap(key, origin(), destination, audience),
    redeem(request: Request, peerAddress: string | undefined): Response | undefined {
      const url = new URL(request.url);
      if (!url.pathname.startsWith(PREFIX)) {
        return;
      }
      const expected = origin();
      const [payload = "", signature = ""] = url.pathname.slice(PREFIX.length).split(".");
      const valid = Buffer.from(sign(key, payload));
      const received = Buffer.from(signature);
      const referer = request.headers.get("referer");
      if (
        request.method !== "GET" ||
        url.origin !== expected ||
        url.search !== "" ||
        !peerAddress ||
        // A LAN listener sees this machine's own address as the peer.
        !(LOOPBACK.test(peerAddress) || peerAddress === url.hostname.replace(/^\[|\]$/gu, "")) ||
        FORWARDED.some((name) => request.headers.has(name)) ||
        (request.headers.has("origin") && request.headers.get("origin") !== expected) ||
        request.headers.get("sec-fetch-site") === "cross-site" ||
        (referer !== null && !referer.startsWith(`${expected}/`)) ||
        valid.length !== received.length ||
        !timingSafeEqual(valid, received)
      ) {
        return forbidden();
      }
      const token: Token = JSON.parse(Buffer.from(payload, "base64url").toString());
      const now = Date.now();
      if (closed || spent.has(token.nonce) || now - token.issued > LIFETIME) {
        return new Response("Gone", { status: 410, headers: { "cache-control": "no-store" } });
      }
      for (const [nonce, issued] of spent) {
        // Expired tokens are rejected by age, so their nonces no longer need tracking.
        if (now - issued > LIFETIME) {
          spent.delete(nonce);
        }
      }
      spent.set(token.nonce, token.issued);
      let { value } = session;
      if (token.audience === "browser") {
        value = crypto.randomUUID();
        browsers.set(value, now);
      }
      return new Response(null, {
        status: 303,
        headers: {
          // The stored absolute URL: re-resolving a path could leave the origin.
          location: token.destination,
          "set-cookie": `${session.name}=${value}; HttpOnly; SameSite=Strict; Path=/${secure()}`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    },
    /** Exact origin, same-site provenance and a live session cookie. */
    guard(request: Request): Response | undefined {
      const url = new URL(request.url);
      const expected = origin();
      const requestOrigin = request.headers.get("origin");
      const site = request.headers.get("sec-fetch-site");
      const referer = request.headers.get("referer");
      let refererOrigin: string | undefined;
      if (referer) {
        try {
          refererOrigin = new URL(referer).origin;
        } catch {
          return forbidden();
        }
      }
      if (
        url.origin !== expected ||
        (requestOrigin && requestOrigin !== expected) ||
        site === "cross-site" ||
        (refererOrigin !== undefined && refererOrigin !== expected) ||
        (site === "same-site" && !requestOrigin) ||
        !authenticates(request)
      ) {
        return forbidden();
      }
    },
    /** Ends every system-browser session; the window credential dies with the process. */
    close() {
      closed = true;
      browsers.clear();
    },
  };
}

export type Bootstrap = ReturnType<typeof createBootstrap>;
