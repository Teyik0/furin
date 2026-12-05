const renders = new Map<string, Promise<unknown>>();

/** As long as the cross-replica render lease: a hung render then stops holding its page. */
const MAX_RENDER_WAIT_MS = 30_000;

/**
 * The render of `key` running in this process, if any. Read it and call
 * `trackRender` in the same synchronous block, or two requests can both lead.
 */
export function runningRender(key: string): Promise<unknown> | undefined {
  return renders.get(key);
}

/** Marks `render` as the in-process render of `key` until it settles or the wait bound passes. */
export function trackRender<T>(key: string, render: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = Promise.race([
    render,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, MAX_RENDER_WAIT_MS);
      timer.unref?.();
    }),
  ]);
  renders.set(key, wait);
  const forget = () => {
    clearTimeout(timer);
    if (renders.get(key) === wait) {
      renders.delete(key);
    }
  };
  wait.then(forget, forget);
  return render;
}
