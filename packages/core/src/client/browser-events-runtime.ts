import type { BrowserEventChannel, BrowserEventEnvelope } from "../shared/browser-events.ts";

type BrowserEventListener = (event: BrowserEventEnvelope) => void;
type BrowserEventConnectionStatus = "connected" | "connecting" | "reconnecting" | "unauthorized";

interface BrowserEventRuntime {
  setSyncAuthentication: (authorized: boolean) => void;
  subscribe: (
    channel: BrowserEventChannel,
    listener: BrowserEventListener
  ) => () => boolean | undefined;
  subscribeStatus: (listener: (status: BrowserEventConnectionStatus) => void) => () => boolean;
}

interface BrowserEventCandidate {
  channel?: unknown;
  data?: unknown;
  version?: unknown;
}

interface SyncEventCandidate {
  context?: unknown;
  cursor?: unknown;
}

/**
 * One connection of the runtime: this app's own `/_furin/events` (`url: null`),
 * or the events of a remote Sync API, streamed or polled through its journal.
 */
export type BrowserEventEndpoint =
  | { sync: boolean; transport: "sse" | "ws"; url: null }
  | { sync: true; transport: "sse"; url: string }
  | { interval: number; sync: true; transport: "poll"; url: string };

export function installBrowserEventsRuntime(
  browser: Window,
  moduleUrlValue: string,
  endpoints: readonly BrowserEventEndpoint[]
): void {
  const runtimeKey = Symbol.for("furin.browser-events.runtime");
  const runtimeWindow = browser as Window &
    typeof globalThis & {
      [key: symbol]: BrowserEventRuntime | undefined;
    };
  if (runtimeWindow[runtimeKey]) {
    return;
  }

  const protocolVersion = 1;
  const clientSuffix = "/_furin/events/client.js";
  const maxDevtoolsEvents = 1000;
  const maxReconnectDelayMs = 5000;

  const isEnvelope = (value: unknown): value is BrowserEventEnvelope => {
    if (value === null || typeof value !== "object") {
      return false;
    }
    const candidate = value as BrowserEventCandidate;
    if (
      candidate.version !== protocolVersion ||
      candidate.data === null ||
      typeof candidate.data !== "object"
    ) {
      return false;
    }
    if (candidate.channel === "sync") {
      const data = candidate.data as SyncEventCandidate;
      return typeof data.cursor === "string" || data.context === "changed";
    }
    return candidate.channel === "diagnostic" || candidate.channel === "devtools";
  };

  const localEventsUrl = (): URL => {
    const moduleUrl = new URL(moduleUrlValue);
    const prefix =
      moduleUrl.pathname.endsWith(clientSuffix) &&
      (moduleUrl.protocol === "http:" || moduleUrl.protocol === "https:")
        ? moduleUrl.pathname.slice(0, -clientSuffix.length)
        : "";
    const url = new URL(`${prefix}/_furin/events`, browser.location.href);
    return url;
  };

  const listeners = {
    devtools: new Set<BrowserEventListener>(),
    diagnostic: new Set<BrowserEventListener>(),
    sync: new Set<BrowserEventListener>(),
  };
  const statusListeners = new Set<(status: BrowserEventConnectionStatus) => void>();
  const buffered: { [K in BrowserEventChannel]: BrowserEventEnvelope[] } = {
    devtools: [],
    diagnostic: [],
    sync: [],
  };
  let status: BrowserEventConnectionStatus = "connecting";

  const updateStatus = (next: BrowserEventConnectionStatus): void => {
    if (status === next) {
      return;
    }
    status = next;
    for (const listener of statusListeners) {
      listener(status);
    }
  };

  const buffer = (event: BrowserEventEnvelope): void => {
    const events = buffered[event.channel];
    events.push(event);
    const limit = event.channel === "devtools" ? maxDevtoolsEvents : 1;
    if (events.length > limit) {
      events.splice(0, events.length - limit);
    }
  };

  const dispatch = (event: BrowserEventEnvelope): void => {
    const channelListeners = listeners[event.channel];
    if (event.channel !== "devtools" || channelListeners.size === 0) {
      buffer(event);
    }
    for (const listener of channelListeners) {
      listener(event);
    }
  };

  const onMessageData = (data: unknown): void => {
    if (typeof data !== "string") {
      return;
    }
    try {
      const event: unknown = JSON.parse(data);
      if (isEnvelope(event)) {
        dispatch(event);
      }
    } catch {
      // A malformed framework event must never affect the application.
    }
  };

  const open = (endpoint: BrowserEventEndpoint, reportsStatus: boolean) => {
    const { sync, transport } = endpoint;
    const remote = endpoint.url !== null;
    // A remote API may sit on another origin: its cookies need explicit credentials.
    const credentials: RequestCredentials = remote ? "include" : "same-origin";
    const eventsUrl = (): URL =>
      endpoint.url === null ? localEventsUrl() : new URL(endpoint.url, browser.location.href);
    const socketUrl = (): string => {
      const url = eventsUrl();
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return url.href;
    };
    const report = (next: BrowserEventConnectionStatus): void => {
      if (reportsStatus) {
        updateStatus(next);
      }
    };
    let reconnectAttempt = 0;
    let reconnectTimer: number | undefined;
    let pollTimer: number | undefined;
    let socket: WebSocket | undefined;
    let eventSource: EventSource | undefined;
    let suspended = false;
    let authPaused = false;
    // Polling authenticates on each journal read; streams check access before connecting.
    let authorized = !sync || transport === "poll";
    // A first refusal matches the context the page was rendered for: only a lost session changed it.
    let wasAuthorized = false;
    let authenticating: AbortController | undefined;

    // Each tick wakes the journal catch-up, which reads `<url>/changes` itself.
    const poll = (): void => {
      if (endpoint.transport !== "poll") {
        return;
      }
      pollTimer = browser.setTimeout(poll, endpoint.interval);
      if (browser.document.visibilityState !== "hidden") {
        dispatch({ channel: "sync", data: { cursor: "" }, version: protocolVersion });
      }
    };

    const retry = (): void => {
      if (suspended || authPaused || reconnectTimer !== undefined) {
        return;
      }
      report("reconnecting");
      const baseDelay = Math.min(250 * 2 ** reconnectAttempt, maxReconnectDelayMs);
      // Shorten by up to 20 % so tabs dropped together (a deploy) do not reconnect
      // in lockstep, also once the backoff reaches its cap.
      const delay = Math.round(baseDelay * (0.8 + Math.random() * 0.2));
      reconnectAttempt += 1;
      reconnectTimer = browser.setTimeout(() => {
        reconnectTimer = undefined;
        connect();
      }, delay);
    };

    const authenticated = (response: Response): void => {
      if (response.status === 401 || response.status === 403) {
        if (wasAuthorized) {
          dispatch({ channel: "sync", data: { context: "changed" }, version: protocolVersion });
        }
        setSyncAuthentication(false);
        return;
      }
      if (!response.ok) {
        throw new Error(`Sync authentication failed: ${response.status}`);
      }
      authorized = true;
      wasAuthorized = true;
      connect();
    };

    const authenticate = async (): Promise<void> => {
      if (authenticating) {
        return;
      }
      const current = new AbortController();
      authenticating = current;
      try {
        const response = await browser.fetch(eventsUrl(), {
          method: "HEAD",
          credentials,
          cache: "no-store",
          signal: current.signal,
        });
        if (!current.signal.aborted) {
          authenticated(response);
        }
      } catch {
        if (!current.signal.aborted) {
          retry();
        }
      } finally {
        if (authenticating === current) {
          authenticating = undefined;
        }
      }
    };

    const connectEventSource = (): void => {
      if (
        eventSource !== undefined &&
        eventSource.readyState !== runtimeWindow.EventSource.CLOSED
      ) {
        return;
      }
      const connection = new runtimeWindow.EventSource(
        eventsUrl().href,
        remote ? { withCredentials: true } : undefined
      );
      eventSource = connection;
      connection.addEventListener("open", () => {
        reconnectAttempt = 0;
        report("connected");
      });
      // This listener belongs to our own EventSource, not window.postMessage.
      // react-doctor-disable-next-line react-doctor/postmessage-origin-risk
      connection.addEventListener("message", (message) => onMessageData(message.data));
      connection.addEventListener("error", () => {
        if (eventSource !== connection || suspended) {
          return;
        }
        report("reconnecting");
        if (
          connection.readyState !== runtimeWindow.EventSource.CLOSED ||
          reconnectTimer !== undefined
        ) {
          return;
        }
        eventSource = undefined;
        authorized = !sync;
        retry();
      });
    };

    const connectSocket = (): void => {
      if (
        socket?.readyState === runtimeWindow.WebSocket.CONNECTING ||
        socket?.readyState === runtimeWindow.WebSocket.OPEN
      ) {
        return;
      }
      const connection = new runtimeWindow.WebSocket(socketUrl());
      socket = connection;
      connection.addEventListener("open", () => {
        reconnectAttempt = 0;
        report("connected");
      });
      // This listener belongs to our same-host WebSocket, not window.postMessage.
      // react-doctor-disable-next-line react-doctor/postmessage-origin-risk
      connection.addEventListener("message", (message) => onMessageData(message.data));
      connection.addEventListener("close", () => {
        if (socket !== connection) {
          return;
        }
        socket = undefined;
        if (suspended || reconnectTimer !== undefined) {
          return;
        }
        authorized = !sync;
        retry();
      });
      connection.addEventListener("error", () => connection.close());
    };

    const connect = (): void => {
      if (suspended || authPaused) {
        return;
      }
      if (!authorized) {
        authenticate();
      } else if (transport === "sse") {
        connectEventSource();
      } else if (transport === "ws") {
        connectSocket();
      } else if (pollTimer === undefined) {
        report("connected");
        poll();
      }
    };

    const suspend = (): void => {
      suspended = true;
      authenticating?.abort();
      authenticating = undefined;
      authorized = !sync || transport === "poll";
      if (reconnectTimer !== undefined) {
        browser.clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      socket?.close();
      socket = undefined;
      eventSource?.close();
      eventSource = undefined;
      if (pollTimer !== undefined) {
        browser.clearTimeout(pollTimer);
        pollTimer = undefined;
      }
    };
    const resume = (): void => {
      if (authPaused) {
        return;
      }
      suspended = false;
      if (socket === undefined && eventSource === undefined && pollTimer === undefined) {
        report("connecting");
      }
      connect();
    };
    const setSyncAuthentication = (valid: boolean): void => {
      if (valid) {
        if (authPaused) {
          authPaused = false;
          resume();
        }
      } else if (!authPaused) {
        authPaused = true;
        suspend();
        report("unauthorized");
      }
    };
    connect();
    return { resume, setSyncAuthentication, suspend, sync };
  };

  // The Sync endpoint reports status (DevTools shows it as the Sync connection).
  const statusOwner = Math.max(
    endpoints.findIndex((endpoint) => endpoint.sync),
    0
  );
  const connections = endpoints.map((endpoint, index) => open(endpoint, index === statusOwner));
  browser.addEventListener("pagehide", () => {
    for (const connection of connections) {
      connection.suspend();
    }
  });
  browser.addEventListener("pageshow", () => {
    for (const connection of connections) {
      connection.resume();
    }
  });
  const setSyncAuthentication = (valid: boolean): void => {
    for (const connection of connections) {
      if (connection.sync) {
        connection.setSyncAuthentication(valid);
      }
    }
  };

  runtimeWindow[runtimeKey] = {
    setSyncAuthentication,
    subscribe(channel, listener) {
      const channelListeners = listeners[channel];
      channelListeners.add(listener);
      for (const event of buffered[channel]) {
        listener(event);
      }
      return () => channelListeners.delete(listener);
    },
    subscribeStatus(listener) {
      statusListeners.add(listener);
      listener(status);
      return () => statusListeners.delete(listener);
    },
  };
}

export function browserEventsClientSource(endpoints: readonly BrowserEventEndpoint[]): string {
  return `(${installBrowserEventsRuntime.toString()})(window, import.meta.url, ${JSON.stringify(endpoints)});\n`;
}
