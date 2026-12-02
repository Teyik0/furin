// Captured before a DOM is installed: they must match the native EventTarget below.
const NativeEvent = Event;
const NativeMessageEvent = MessageEvent;

/**
 * A minimal EventSource over `globalThis.fetch`, so a test's fetch routing
 * (proxies, cookies) also carries the event stream. A closed or refused
 * stream ends CLOSED: reconnection is left to the caller, as after an HTTP error.
 */
export class FetchEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static readonly instances: FetchEventSource[] = [];

  readonly url: string;
  readonly withCredentials: boolean;
  readyState = FetchEventSource.CONNECTING;
  readonly #controller = new AbortController();

  constructor(url: string | URL, init?: EventSourceInit) {
    super();
    this.url = String(url);
    this.withCredentials = init?.withCredentials === true;
    FetchEventSource.instances.push(this);
    this.#read().catch(() => this.#fail());
  }

  close(): void {
    this.readyState = FetchEventSource.CLOSED;
    this.#controller.abort();
  }

  /** A network cut: the stream errors and stays closed. */
  drop(): void {
    this.close();
    this.dispatchEvent(new NativeEvent("error"));
  }

  async #read(): Promise<void> {
    const response = await fetch(this.url, {
      credentials: this.withCredentials ? "include" : "same-origin",
      headers: { accept: "text/event-stream" },
      signal: this.#controller.signal,
    });
    if (!(response.ok && response.body) || this.readyState === FetchEventSource.CLOSED) {
      this.#controller.abort();
      this.#fail();
      return;
    }
    this.readyState = FetchEventSource.OPEN;
    this.dispatchEvent(new NativeEvent("open"));
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end = buffer.indexOf("\n\n");
      while (end !== -1) {
        const data = buffer
          .slice(0, end)
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .join("\n");
        buffer = buffer.slice(end + 2);
        if (data) {
          this.dispatchEvent(new NativeMessageEvent("message", { data }));
        }
        end = buffer.indexOf("\n\n");
      }
    }
    this.#fail();
  }

  #fail(): void {
    if (this.readyState === FetchEventSource.CLOSED && this.#controller.signal.aborted) {
      return;
    }
    this.readyState = FetchEventSource.CLOSED;
    this.dispatchEvent(new NativeEvent("error"));
  }
}
