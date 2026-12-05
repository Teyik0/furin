const renders = new Map<string, Promise<unknown>>();

/**
 * The render of `key` running in this process, if any. Read it and call
 * `trackRender` in the same synchronous block, or two requests can both lead.
 */
export function runningRender(key: string): Promise<unknown> | undefined {
  return renders.get(key);
}

/** Marks `render` as the in-process render of `key` until it settles. */
export function trackRender<T>(key: string, render: Promise<T>): Promise<T> {
  renders.set(key, render);
  const forget = () => {
    if (renders.get(key) === render) {
      renders.delete(key);
    }
  };
  render.then(forget, forget);
  return render;
}
