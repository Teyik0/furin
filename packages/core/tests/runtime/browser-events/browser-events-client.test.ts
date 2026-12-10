import { expect, jest, test } from "bun:test";
import {
  browserEventsClientSource,
  installBrowserEventsRuntime,
} from "../../../src/client/browser-events-runtime.ts";
import { installDom, uninstallDom } from "../../support/dom.ts";

const RUNTIME_KEY = Symbol.for("furin.browser-events.runtime");
const TestRuntimeEvent = Event;
const TestRuntimeMessageEvent = MessageEvent;

interface BrowserEventEnvelope {
  channel: "diagnostic" | "devtools" | "sync";
  data: unknown;
  version: 1;
}

interface BrowserEventRuntime {
  setSyncAuthentication: (authorized: boolean) => void;
  subscribe: (
    channel: BrowserEventEnvelope["channel"],
    listener: (event: BrowserEventEnvelope) => void
  ) => () => void;
  subscribeStatus: (listener: (status: string) => void) => () => void;
}

test.each(["ws", "sse"] as const)(
  "%s pauses on global denial and resumes explicitly with HttpOnly cookie credentials",
  async (transport) => {
    installDom();
    TestWebSocket.instances.length = 0;
    TestEventSource.instances.length = 0;
    const originalSocket = window.WebSocket;
    const originalSource = window.EventSource;
    const originalFetch = window.fetch;
    window.WebSocket = TestWebSocket as unknown as typeof WebSocket;
    window.EventSource = TestEventSource as unknown as typeof EventSource;
    let valid = false;
    const checks: RequestInit[] = [];
    window.fetch = ((_input, init) => {
      if (init) {
        checks.push(init);
      }
      return Promise.resolve(new Response(null, { status: valid ? 200 : 401 }));
    }) as typeof fetch;
    try {
      installBrowserEventsRuntime(window, "http://localhost:3000/_furin/events/client.js", [
        { sync: true, transport, url: null },
      ]);
      const runtime = (window as typeof window & { [RUNTIME_KEY]: BrowserEventRuntime })[
        RUNTIME_KEY
      ];
      const statuses: string[] = [];
      runtime.subscribeStatus((status) => statuses.push(status));
      await Bun.sleep(10);
      expect(statuses.at(-1)).toBe("unauthorized");
      expect(TestWebSocket.instances.length + TestEventSource.instances.length).toBe(0);
      await Bun.sleep(300);
      expect(checks).toHaveLength(1);
      valid = true;
      runtime.setSyncAuthentication(true);
      await Bun.sleep(10);
      expect(checks[1]?.credentials).toBe("same-origin");
      expect(checks[1]?.method).toBe("HEAD");
      const connection =
        transport === "ws" ? TestWebSocket.instances[0] : TestEventSource.instances[0];
      if (!connection) {
        throw new Error("Expected an authenticated event connection");
      }
      connection.open();
      const events: BrowserEventEnvelope[] = [];
      runtime.subscribe("sync", (event) => events.push(event));
      connection.receive({ channel: "sync", data: { context: "changed" }, version: 1 });
      expect(events.at(-1)?.data).toEqual({ context: "changed" });
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      Reflect.deleteProperty(window, RUNTIME_KEY);
      window.fetch = originalFetch;
      window.WebSocket = originalSocket;
      window.EventSource = originalSource;
      await uninstallDom();
    }
  }
);

test("a visitor never signed in gets no Sync context change; one whose session ended does", async () => {
  installDom();
  TestEventSource.instances.length = 0;
  const originalSource = window.EventSource;
  const originalFetch = window.fetch;
  window.EventSource = TestEventSource as unknown as typeof EventSource;
  let valid = false;
  window.fetch = (() =>
    Promise.resolve(new Response(null, { status: valid ? 200 : 401 }))) as unknown as typeof fetch;
  try {
    installBrowserEventsRuntime(window, "http://localhost:3000/_furin/events/client.js", [
      { sync: true, transport: "sse", url: null },
    ]);
    const runtime = (window as typeof window & { [RUNTIME_KEY]: BrowserEventRuntime })[RUNTIME_KEY];
    const events: BrowserEventEnvelope[] = [];
    runtime.subscribe("sync", (event) => events.push(event));
    await Bun.sleep(10);
    // The page was rendered for this anonymous visitor: nothing to clear, nothing to recover.
    expect(events).toEqual([]);

    valid = true;
    runtime.setSyncAuthentication(true);
    await Bun.sleep(10);
    TestEventSource.instances[0]?.open();
    valid = false;
    window.dispatchEvent(new window.Event("pagehide"));
    window.dispatchEvent(new window.Event("pageshow"));
    await Bun.sleep(10);
    expect(events.map((event) => event.data)).toEqual([{ context: "changed" }]);
  } finally {
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    window.fetch = originalFetch;
    window.EventSource = originalSource;
    await uninstallDom();
  }
});

class TestWebSocket extends EventTarget {
  static readonly CLOSED = 3;
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly instances: TestWebSocket[] = [];

  readonly url: string;
  readyState = TestWebSocket.CONNECTING;

  constructor(url: string | URL) {
    super();
    this.url = String(url);
    TestWebSocket.instances.push(this);
  }

  close(): void {
    this.readyState = TestWebSocket.CLOSED;
  }

  serverClose(): void {
    this.readyState = TestWebSocket.CLOSED;
    this.dispatchEvent(new TestRuntimeEvent("close"));
  }

  open(): void {
    this.readyState = TestWebSocket.OPEN;
    this.dispatchEvent(new TestRuntimeEvent("open"));
  }

  receive(event: BrowserEventEnvelope): void {
    this.dispatchEvent(new TestRuntimeMessageEvent("message", { data: JSON.stringify(event) }));
  }
}

class TestEventSource extends EventTarget {
  static readonly CLOSED = 2;
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly instances: TestEventSource[] = [];

  readonly url: string;
  readonly withCredentials: boolean;
  readyState = TestEventSource.CONNECTING;

  constructor(url: string | URL, init?: EventSourceInit) {
    super();
    this.url = String(url);
    this.withCredentials = init?.withCredentials === true;
    TestEventSource.instances.push(this);
  }

  close(): void {
    this.readyState = TestEventSource.CLOSED;
  }

  open(): void {
    this.readyState = TestEventSource.OPEN;
    this.dispatchEvent(new TestRuntimeEvent("open"));
  }

  receive(event: BrowserEventEnvelope): void {
    this.dispatchEvent(new TestRuntimeMessageEvent("message", { data: JSON.stringify(event) }));
  }

  disconnect(): void {
    this.readyState = TestEventSource.CONNECTING;
    this.dispatchEvent(new TestRuntimeEvent("error"));
  }

  fail(): void {
    this.readyState = TestEventSource.CLOSED;
    this.dispatchEvent(new TestRuntimeEvent("error"));
  }
}

test.serial("SSE reconnects after the stream closes permanently", async () => {
  installDom();
  TestEventSource.instances.length = 0;
  const originalEventSource = window.EventSource;
  window.EventSource = TestEventSource as unknown as typeof EventSource;
  try {
    installBrowserEventsRuntime(window, "https://example.com/_furin/events/client.js", [
      { sync: false, transport: "sse", url: null },
    ]);
    const [first] = TestEventSource.instances;
    first?.open();
    first?.fail();
    const deadline = Date.now() + 2000;
    while (TestEventSource.instances.length < 2 && Date.now() < deadline) {
      // biome-ignore lint/performance/noAwaitInLoops: the retry timer must fire before this assertion.
      await Bun.sleep(25);
    }
    expect(TestEventSource.instances).toHaveLength(2);
    expect(TestEventSource.instances[1]?.url).toBe(first?.url);
  } finally {
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    window.EventSource = originalEventSource;
    await uninstallDom();
  }
});

test.serial("SSE retries are jittered like WebSocket retries", async () => {
  installDom();
  TestEventSource.instances.length = 0;
  const originalEventSource = window.EventSource;
  const originalSetTimeout = window.setTimeout;
  window.EventSource = TestEventSource as unknown as typeof EventSource;
  const delays: number[] = [];
  window.setTimeout = ((handler: () => void, delay: number) => {
    delays.push(delay);
    return originalSetTimeout(handler, delay);
  }) as typeof setTimeout;
  const random = jest.spyOn(Math, "random").mockReturnValue(0);
  try {
    installBrowserEventsRuntime(window, "https://example.com/_furin/events/client.js", [
      { sync: false, transport: "sse", url: null },
    ]);
    TestEventSource.instances[0]?.fail();
    expect(delays).toEqual([200]);
  } finally {
    random.mockRestore();
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    window.setTimeout = originalSetTimeout;
    window.EventSource = originalEventSource;
    await uninstallDom();
  }
});

test.serial("retries keep their jitter once the backoff reaches its cap", async () => {
  installDom();
  TestEventSource.instances.length = 0;
  const originalEventSource = window.EventSource;
  const originalSetTimeout = window.setTimeout;
  window.EventSource = TestEventSource as unknown as typeof EventSource;
  const delays: number[] = [];
  const timers: (() => void)[] = [];
  window.setTimeout = ((handler: () => void, delay: number) => {
    delays.push(delay);
    timers.push(handler);
    return timers.length;
  }) as typeof setTimeout;
  const random = jest.spyOn(Math, "random");
  try {
    installBrowserEventsRuntime(window, "https://example.com/_furin/events/client.js", [
      { sync: false, transport: "sse", url: null },
    ]);
    // Two tabs at the capped backoff drawing different jitter values.
    for (const value of [0, 0, 0, 0, 0, 0, 0.6, 0.9]) {
      random.mockReturnValue(value);
      TestEventSource.instances.at(-1)?.fail();
      timers.at(-1)?.();
    }
    const [first, second] = delays.slice(-2);
    expect(first).not.toBe(second);
  } finally {
    random.mockRestore();
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    window.setTimeout = originalSetTimeout;
    window.EventSource = originalEventSource;
    await uninstallDom();
  }
});

test.serial("SSE browser events reconnect and keep the sync subscription", async () => {
  installDom();
  TestEventSource.instances.length = 0;
  const originalEventSource = window.EventSource;
  window.EventSource = TestEventSource as unknown as typeof EventSource;

  try {
    installBrowserEventsRuntime(window, "https://example.com/admin/_furin/events/client.js", [
      { sync: false, transport: "sse", url: null },
    ]);
    const runtime = (window as typeof window & { [RUNTIME_KEY]?: BrowserEventRuntime })[
      RUNTIME_KEY
    ];
    const received: BrowserEventEnvelope[] = [];
    const statuses: string[] = [];
    runtime?.subscribe("sync", (event) => received.push(event));
    runtime?.subscribeStatus((status) => statuses.push(status));

    const [source] = TestEventSource.instances;
    expect(source?.url).toBe("http://localhost:3000/admin/_furin/events");
    source?.open();
    source?.receive({ channel: "sync", data: { cursor: "7" }, version: 1 });
    source?.disconnect();
    source?.open();
    source?.receive({ channel: "sync", data: { cursor: "8" }, version: 1 });

    expect(received.map((event) => event.data)).toEqual([{ cursor: "7" }, { cursor: "8" }]);
    expect(statuses).toEqual(["connecting", "connected", "reconnecting", "connected"]);
    expect(TestEventSource.instances).toHaveLength(1);

    window.dispatchEvent(new window.Event("pagehide"));
    window.dispatchEvent(new window.Event("pageshow"));
    expect(TestEventSource.instances).toHaveLength(2);
  } finally {
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    window.EventSource = originalEventSource;
    await uninstallDom();
  }
});

test.serial("browser event consumers share one multiplexed connection", async () => {
  installDom();
  TestWebSocket.instances.length = 0;
  const originalWebSocket = window.WebSocket;
  window.WebSocket = TestWebSocket as unknown as typeof WebSocket;

  try {
    installBrowserEventsRuntime(window, "http://localhost:3000/_furin/events/client.js", [
      { sync: false, transport: "ws", url: null },
    ]);
    const runtime = (window as typeof window & { [RUNTIME_KEY]?: BrowserEventRuntime })[
      RUNTIME_KEY
    ];
    expect(runtime).toBeDefined();

    const received: BrowserEventEnvelope[] = [];
    const statuses: string[] = [];
    runtime?.subscribeStatus((status) => statuses.push(status));
    runtime?.subscribe("sync", (event) => received.push(event));
    runtime?.subscribe("diagnostic", (event) => received.push(event));
    runtime?.subscribe("devtools", (event) => received.push(event));

    expect(TestWebSocket.instances).toHaveLength(1);
    const [socket] = TestWebSocket.instances;
    socket?.open();
    socket?.receive({ channel: "sync", data: { cursor: "42" }, version: 1 });

    expect(received).toEqual([{ channel: "sync", data: { cursor: "42" }, version: 1 }]);
    expect(socket?.url).toBe("ws://localhost:3000/_furin/events");
    expect(statuses).toEqual(["connecting", "connected"]);

    const replayed: BrowserEventEnvelope[] = [];
    runtime?.subscribe("sync", (event) => replayed.push(event));
    expect(replayed).toEqual([{ channel: "sync", data: { cursor: "42" }, version: 1 }]);

    jest.useFakeTimers();
    socket?.serverClose();
    expect(statuses.at(-1)).toBe("reconnecting");
    jest.advanceTimersByTime(1000);
    expect(TestWebSocket.instances).toHaveLength(2);
  } finally {
    jest.useRealTimers();
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    window.WebSocket = originalWebSocket;
    await uninstallDom();
  }
});

test.serial("browser event status returns to connecting when a cached page resumes", async () => {
  installDom();
  TestWebSocket.instances.length = 0;
  const originalWebSocket = window.WebSocket;
  window.WebSocket = TestWebSocket as unknown as typeof WebSocket;

  try {
    installBrowserEventsRuntime(window, "http://localhost:3000/_furin/events/client.js", [
      { sync: false, transport: "ws", url: null },
    ]);
    const runtime = (window as typeof window & { [RUNTIME_KEY]?: BrowserEventRuntime })[
      RUNTIME_KEY
    ];
    const statuses: string[] = [];
    runtime?.subscribeStatus((status) => statuses.push(status));
    TestWebSocket.instances[0]?.open();

    window.dispatchEvent(new window.Event("pagehide"));
    window.dispatchEvent(new window.Event("pageshow"));

    expect(statuses).toEqual(["connecting", "connected", "connecting"]);
    expect(TestWebSocket.instances).toHaveLength(2);
  } finally {
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    window.WebSocket = originalWebSocket;
    await uninstallDom();
  }
});

test.serial("a remote Sync keeps development diagnostics on this app's own socket", async () => {
  installDom();
  TestWebSocket.instances.length = 0;
  TestEventSource.instances.length = 0;
  const originalSocket = window.WebSocket;
  const originalSource = window.EventSource;
  const originalFetch = window.fetch;
  window.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  window.EventSource = TestEventSource as unknown as typeof EventSource;
  const checks: { init: RequestInit | undefined; url: string }[] = [];
  window.fetch = ((input, init) => {
    checks.push({ init, url: String(input) });
    return Promise.resolve(new Response(null, { status: 200 }));
  }) as typeof fetch;
  try {
    installBrowserEventsRuntime(window, "http://localhost:3000/_furin/events/client.js", [
      { sync: false, transport: "ws", url: null },
      { sync: true, transport: "sse", url: "https://api.example.com/_furin/sync/events" },
    ]);
    const runtime = (window as typeof window & { [RUNTIME_KEY]: BrowserEventRuntime })[RUNTIME_KEY];
    const statuses: string[] = [];
    runtime.subscribeStatus((status) => statuses.push(status));
    await Bun.sleep(10);
    const [socket] = TestWebSocket.instances;
    const [source] = TestEventSource.instances;
    expect(socket?.url).toBe("ws://localhost:3000/_furin/events");
    expect(source?.url).toBe("https://api.example.com/_furin/sync/events");
    expect(source?.withCredentials).toBe(true);
    expect(checks.map(({ init, url }) => [url, init?.method, init?.credentials])).toEqual([
      ["https://api.example.com/_furin/sync/events", "HEAD", "include"],
    ]);

    socket?.open();
    source?.open();
    const received: BrowserEventEnvelope[] = [];
    runtime.subscribe("diagnostic", (event) => received.push(event));
    runtime.subscribe("sync", (event) => received.push(event));
    socket?.receive({ channel: "diagnostic", data: { kind: "clear" }, version: 1 });
    source?.receive({ channel: "sync", data: { cursor: "3" }, version: 1 });
    expect(received.map((event) => event.channel)).toEqual(["diagnostic", "sync"]);

    // Signing out pauses the remote Sync only; diagnostics stay connected.
    runtime.setSyncAuthentication(false);
    expect(source?.readyState).toBe(TestEventSource.CLOSED);
    expect(socket?.readyState).toBe(TestWebSocket.OPEN);
    // The status DevTools shows is the Sync connection's, not the diagnostics socket's.
    expect(statuses.at(-1)).toBe("unauthorized");
  } finally {
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    window.fetch = originalFetch;
    window.WebSocket = originalSocket;
    window.EventSource = originalSource;
    await uninstallDom();
  }
});

test.serial("a polled remote Sync resumes after a cached page without a stream check", async () => {
  installDom();
  const originalFetch = window.fetch;
  const checks: string[] = [];
  window.fetch = ((input) => {
    checks.push(String(input));
    return Promise.resolve(new Response(null, { status: 200 }));
  }) as typeof fetch;
  try {
    installBrowserEventsRuntime(window, "http://localhost:3000/_furin/events/client.js", [
      { interval: 60_000, sync: true, transport: "poll", url: "/api/_furin/sync" },
    ]);
    const runtime = (window as typeof window & { [RUNTIME_KEY]: BrowserEventRuntime })[RUNTIME_KEY];
    const ticks: BrowserEventEnvelope[] = [];
    runtime.subscribe("sync", (event) => ticks.push(event));
    window.dispatchEvent(new window.Event("pagehide"));
    window.dispatchEvent(new window.Event("pageshow"));
    await Bun.sleep(10);
    expect(checks).toEqual([]);
    expect(ticks).toHaveLength(2);
  } finally {
    window.dispatchEvent(new window.Event("pagehide"));
    Reflect.deleteProperty(window, RUNTIME_KEY);
    window.fetch = originalFetch;
    await uninstallDom();
  }
});

test("browser event client source is a self-contained module", () => {
  const source = browserEventsClientSource([{ sync: false, transport: "ws", url: null }]);
  const transpiler = new Bun.Transpiler({ loader: "js" });

  expect(() => transpiler.transformSync(source)).not.toThrow();
  expect(source).toContain(
    '(window, import.meta.url, [{"sync":false,"transport":"ws","url":null}])'
  );
  expect(source).not.toContain("browser-events-client");
});
