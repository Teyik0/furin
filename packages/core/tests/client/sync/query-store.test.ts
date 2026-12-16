import { expect, test } from "bun:test";
import { QueryStore } from "../../../src/client/query-store.ts";

const url = "http://localhost/cards";
const identity = { id: "board.cards", scope: { boardId: "alpha" }, session: "alice" };
const SECURE_REQUEST_KEY = /#furin-query:[a-f0-9]{32}:1$/;
test("invalid header coercion reaches the query error instead of crashing key generation", async () => {
  const store = new QueryStore(undefined, undefined);
  const invalid = {
    toString: () => {
      throw new Error("invalid header");
    },
  };
  const reference = {
    client: store,
    path: "/cards",
    url,
    load: async () => ({ data: String(invalid), error: null }),
  };
  const key = store.readKey(reference, { headers: { Authorization: invalid } });
  store.bind(key, reference.load);
  await store.fetch(key);
  expect(store.snapshot(key).error).toEqual(new Error("invalid header"));
  expect(store.snapshot(key).data).toBeUndefined();
});

function result(data: unknown, session: string) {
  return {
    data,
    error: null,
    response: new Response(null, {
      headers: { "x-furin-query": JSON.stringify({ ...identity, session }) },
    }),
  };
}

test("request-scoped seeds stay isolated when browser UUID APIs are unavailable", () => {
  const uuid = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
  const random = Object.getOwnPropertyDescriptor(globalThis.crypto, "getRandomValues");
  const originalUuid = globalThis.crypto.randomUUID;
  const originalRandom = globalThis.crypto.getRandomValues;
  try {
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      configurable: true,
      value: undefined,
    });
    for (const secureRandom of [originalRandom, undefined]) {
      Object.defineProperty(globalThis.crypto, "getRandomValues", {
        configurable: true,
        value: secureRandom,
      });
      const server = new QueryStore(undefined, undefined);
      const reference = {
        client: server,
        path: "/cards",
        url,
        load: async () => result("Alice", "alice"),
      };
      const options = { headers: { Authorization: "private-alice" } };
      const serverKey = server.readKey(reference, options);
      if (secureRandom) {
        expect(serverKey).toMatch(SECURE_REQUEST_KEY);
      }
      server.observe(serverKey, result("Alice", "alice"), server.generation());
      const browser = new QueryStore(undefined, undefined);
      browser.hydrate(server.dehydrate());
      const browserKey = browser.readKey({ ...reference, client: browser }, options);
      expect(browserKey).not.toBe(serverKey);
      expect(browser.snapshot(browserKey).data).toBeUndefined();
      expect(browser.snapshot(url).data).toBeUndefined();
    }
  } finally {
    if (uuid) {
      Object.defineProperty(globalThis.crypto, "randomUUID", uuid);
    } else {
      Reflect.deleteProperty(globalThis.crypto, "randomUUID");
    }
    if (random) {
      Object.defineProperty(globalThis.crypto, "getRandomValues", random);
    } else {
      Reflect.deleteProperty(globalThis.crypto, "getRandomValues");
    }
  }
  expect(globalThis.crypto.randomUUID).toBe(originalUuid);
  expect(globalThis.crypto.getRandomValues).toBe(originalRandom);
});

test("a dependency-only seed leaves its GET stale so consumers fetch the full response", async () => {
  const store = new QueryStore(undefined, undefined);
  let loads = 0;
  store.bind(url, () => {
    loads += 1;
    return Promise.resolve(result(["Fresh"], "alice"));
  });
  store.hydrate([{ url, data: undefined, identity, bindings: [] }]);
  expect(store.dehydrate()).toEqual([]);
  await store.fetch(url);
  expect(loads).toBe(1);
  expect(store.snapshot(url).data).toEqual(["Fresh"]);
});

test("request-specific seeds retain isolated identities without serializing credentials", () => {
  const store = new QueryStore(undefined, undefined);
  const reference = {
    client: store,
    path: "/cards",
    url,
    load: async () => result("Alice", "alice"),
  };
  const aliceKey = store.readKey(reference, { headers: { Authorization: "Bearer private-alice" } });
  store.observe(aliceKey, result("Alice", "alice"), store.generation());
  expect(store.dehydrate()).toMatchObject([{ url: aliceKey, data: "Alice", identity }]);
  expect(JSON.stringify(store.dehydrate())).not.toContain("private-alice");
  const bobKey = store.readKey(reference, { headers: { Authorization: "Bearer private-bob" } });
  store.observe(bobKey, result("Bob", "bob"), store.generation());
  expect(store.snapshot(aliceKey).data).toBe("Alice");
  expect(store.snapshot(bobKey).data).toBe("Bob");
  expect(store.dehydrate()).toMatchObject([
    { url: aliceKey, data: "Alice", identity },
    { url: bobKey, data: "Bob", identity: { session: "bob" } },
  ]);
  expect(JSON.stringify(store.dehydrate())).not.toContain("private-bob");
  const browser = new QueryStore(undefined, undefined);
  browser.hydrate(store.dehydrate(), "https://browser.example");
  expect(browser.snapshot("https://browser.example/cards").data).toBeUndefined();
  const browserReference = {
    ...reference,
    client: browser,
    url: "https://browser.example/cards",
  };
  const browserAlice = browser.readKey(browserReference, {
    headers: { Authorization: "Bearer private-alice" },
  });
  expect(browser.snapshot(browserAlice).data).toBeUndefined();
});

test("a principal change clears reads sharing the same credential options and rejects their late response", () => {
  const store = new QueryStore(undefined, undefined);
  const reference = {
    client: store,
    path: "/cards",
    url,
    load: async () => result("Alice", "alice"),
  };
  const headers = () => ({ Authorization: "current token" });
  const key = store.readKey(reference, { headers });
  const other = store.readKey({ ...reference, url: "http://localhost/profile" }, { headers });
  const isolated = store.readKey(reference, { headers: { Authorization: "separate" } });
  for (const entry of [key, other]) {
    store.observe(entry, result("Alice", "alice"), store.generation());
  }
  store.observe(isolated, result("Independent", "independent"), store.generation());
  const previous = store.generation();
  store.observe(key, result("Bob", "bob"), previous);
  expect(store.snapshot(key).data).toBe("Bob");
  expect(store.snapshot(other).data).toBeUndefined();
  expect(store.snapshot(isolated).data).toBe("Independent");
  expect(store.generation()).toBeGreaterThan(previous);
  store.observe(other, result("Late Alice", "alice"), previous);
  expect(store.snapshot(other).data).toBeUndefined();
});

test("a session change lets an independent active query recover from an obsolete response", async () => {
  const store = new QueryStore(undefined, undefined);
  const reference = {
    client: store,
    path: "/cards",
    url,
    load: async () => result("Alice", "alice"),
  };
  const shared = store.readKey(reference, { headers: () => ({ Authorization: "current token" }) });
  const independent = store.readKey(reference, { headers: { Authorization: "independent" } });
  store.observe(shared, result("Alice", "alice"), store.generation());
  const delayed = Promise.withResolvers<ReturnType<typeof result>>();
  let reads = 0;
  store.bind(independent, () => {
    reads += 1;
    return reads === 1 ? delayed.promise : Promise.resolve(result("Independent", "independent"));
  });
  const unsubscribe = store.subscribe(independent, () => undefined);
  try {
    const fetching = store.fetch(independent);
    await Bun.sleep(0);
    store.observe(shared, result("Bob", "bob"), store.generation());
    delayed.resolve(result("Obsolete", "independent"));
    await fetching;
    await Bun.sleep(0);
    expect(store.snapshot(independent).data).toBe("Independent");
    expect(store.snapshot(independent).isFetching).toBe(false);
    expect(reads).toBe(2);
  } finally {
    unsubscribe();
  }
});

test("a stale read cannot confirm an optimistic increment twice", async () => {
  const store = new QueryStore(undefined, undefined);
  store.observe(url, result(0, "alice"), store.generation());
  const stale = Promise.withResolvers<ReturnType<typeof result>>();
  let reads = 0;
  store.bind(url, () => {
    reads += 1;
    return reads === 1 ? stale.promise : Promise.resolve(result(1, "alice"));
  });
  store.subscribe(url, () => undefined);
  store.invalidate([identity]);
  await Promise.resolve();
  const projection = store.begin();
  store.update(projection, url, (data) => Number(data) + 1);
  stale.resolve(result(1, "alice"));
  await store.fetch(url);
  expect(store.snapshot(url).data).toBe(1);
  store.finish(projection, "success");
  await store.fetch(url);
  expect(store.snapshot(url).data).toBe(1);
  expect(reads).toBe(2);
});

test("late streamed hydration cannot replace a newer committed mutation or another session", () => {
  const store = new QueryStore(undefined, undefined);
  store.observe(url, result(0, "alice"), store.generation());
  const hydrate = store.captureHydration();
  const projection = store.begin();
  store.update(projection, url, (value) => Number(value) + 1);
  store.finish(projection, "success");
  store.observe(url, result(1, "alice"), store.generation());
  hydrate([{ url, identity, data: 0 }], undefined);
  expect(store.snapshot(url).data).toBe(1);
  store.observe(url, result(2, "bob"), store.generation());
  hydrate([{ url, identity, data: 0 }], undefined);
  expect(store.snapshot(url).data).toBe(2);
});

test("navigation seeds of a read first seen during the request yield to an invalidation", () => {
  const browser = new QueryStore("https://app.example", undefined);
  const hydrate = browser.captureHydration();
  browser.invalidate([identity]);
  hydrate([{ url, identity, data: "Before", path: "/cards" }], "https://app.example");
  expect(browser.snapshot(url).data).toBeUndefined();
  const key = browser.readKey(
    {
      client: browser,
      path: "/cards",
      url: "https://app.example/api/cards",
      load: async () => result("After", "alice"),
    },
    undefined
  );
  expect(browser.snapshot(key).data).toBeUndefined();
});

test("a completed GET supersedes an older streamed snapshot", () => {
  const store = new QueryStore(undefined, undefined);
  store.observe(url, result(0, "alice"), store.generation());
  const hydrate = store.captureHydration();
  store.observe(url, result(1, "alice"), store.generation());
  hydrate([{ url, identity, data: 0 }], undefined);
  expect(store.snapshot(url).data).toBe(1);
});

test("rollback removes only its own contribution and holds reads until other writes settle", async () => {
  const store = new QueryStore(undefined, undefined);
  store.observe(url, result(0, "alice"), store.generation());
  let reads = 0;
  store.bind(url, () => {
    reads += 1;
    return Promise.resolve(result(1, "alice"));
  });
  const a = store.begin();
  const b = store.begin();
  store.update(a, url, (value) => Number(value) + 1);
  store.update(b, url, (value) => Number(value) + 1);
  expect(store.snapshot(url).data).toBe(2);
  store.invalidate([identity]);
  store.finish(a, "error");
  expect(store.snapshot(url).data).toBe(1);
  expect(reads).toBe(0);
  store.finish(b, "success");
  await store.fetch(url);
  expect(store.snapshot(url).data).toBe(1);
});

test("scoped invalidation refreshes all variants of one board and leaves another board fresh", async () => {
  const store = new QueryStore(undefined, undefined);
  let reads = 0;
  for (const path of [`${url}?filter=done`, `${url}?filter=todo`, `${url}/other`]) {
    const response = result(path, "alice");
    if (path.endsWith("other")) {
      response.response.headers.set(
        "x-furin-query",
        JSON.stringify({ ...identity, scope: { boardId: "beta" } })
      );
    }
    store.observe(path, response, store.generation());
    store.bind(path, () => {
      reads += 1;
      return Promise.resolve(response);
    });
    store.subscribe(path, () => undefined);
  }
  store.invalidate([identity]);
  await Promise.all([
    store.fetch(`${url}?filter=done`),
    store.fetch(`${url}?filter=todo`),
    store.fetch(`${url}/other`),
  ]);
  expect(reads).toBe(2);
});

test("an invalidation omitting a param refreshes every value of it; numbers name URL params", async () => {
  const store = new QueryStore(undefined, undefined);
  const reads: string[] = [];
  const read = (boardId: string, column: string) => {
    const path = `http://localhost/boards/${boardId}/columns/${column}`;
    const response = {
      data: path,
      error: null,
      response: new Response(null, {
        headers: {
          "x-furin-query": JSON.stringify({
            id: "/boards/:boardId/columns/:column",
            scope: { boardId, column },
            session: "alice",
          }),
        },
      }),
    };
    store.observe(path, response, store.generation());
    store.bind(path, () => {
      reads.push(`${boardId}/${column}`);
      return Promise.resolve(response);
    });
    store.subscribe(path, () => undefined);
    return path;
  };
  const paths = [read("1", "todo"), read("1", "done"), read("2", "todo")];
  const refetch = async (scope: { [param: string]: string | number }) => {
    reads.length = 0;
    store.invalidate([{ id: "/boards/:boardId/columns/:column", scope }]);
    await Promise.all(paths.map((path) => store.fetch(path)));
    return reads.toSorted();
  };
  expect(await refetch({ boardId: 1 })).toEqual(["1/done", "1/todo"]);
  expect(await refetch({ column: "todo" })).toEqual(["1/todo", "2/todo"]);
  expect(await refetch({})).toEqual(["1/done", "1/todo", "2/todo"]);
  expect(await refetch({ boardId: "2", column: "done" })).toEqual([]);
});

test("a different principal clears the old session and discards its in-flight responses", () => {
  const store = new QueryStore(undefined, undefined);
  const oldGeneration = store.generation();
  store.observe(url, result("Alice", "alice"), oldGeneration);
  store.observe(`${url}/private`, result("Alice private", "alice"), oldGeneration);
  store.observe(url, result("Bob", "bob"), oldGeneration);
  expect(store.snapshot(`${url}/private`).data).toBeUndefined();
  store.observe(url, result("Late Alice", "alice"), oldGeneration);
  expect(store.snapshot(url).data).toBe("Bob");
});

test("a session change releases mutation projections", () => {
  const store = new QueryStore(undefined, undefined);
  store.observe(url, result(0, "alice"), store.generation());
  const projection = store.begin();
  let removed = 0;
  projection.onRemove = () => {
    removed += 1;
  };
  store.update(projection, url, (value) => Number(value) + 1);
  store.observe(`${url}/session`, result(2, "bob"), store.generation());
  expect(removed).toBe(1);
  expect(store.snapshot(url).data).toBeUndefined();
});

test("hydration remaps an in-process Eden origin and avoids a duplicate initial GET", async () => {
  const store = new QueryStore("https://app.example", undefined);
  store.hydrate([{ url, identity, data: ["SSR"], local: true }], "https://app.example");
  let reads = 0;
  store.bind("https://app.example/cards", () => {
    reads += 1;
    return Promise.resolve(result([], "alice"));
  });
  await store.fetch("https://app.example/cards");
  expect(store.snapshot("https://app.example/cards").data).toEqual(["SSR"]);
  expect(reads).toBe(0);
});

test("hydration preserves external origins when serialized again", () => {
  const store = new QueryStore("https://app.example", undefined);
  store.hydrate([{ url: "https://api.example/cards", identity, data: [], local: false }]);
  expect(store.dehydrate()).toMatchObject([{ url: "https://api.example/cards", local: false }]);
});

test("journal retention resets revalidate observed reads even without loader dependencies", async () => {
  const store = new QueryStore(undefined, undefined);
  store.observe(url, result("Before", "alice"), store.generation());
  store.bind(url, () => Promise.resolve(result("After", "alice")));
  store.subscribe(url, () => undefined);
  store.invalidateAll();
  await store.fetch(url);
  expect(store.snapshot(url).data).toBe("After");
});

test("an invalidation during error recovery schedules the newest read", async () => {
  const store = new QueryStore(undefined, undefined);
  store.observe(url, result(0, "alice"), store.generation());
  const stale = Promise.withResolvers<ReturnType<typeof result>>();
  let reads = 0;
  store.bind(url, () => {
    reads += 1;
    if (reads === 1) {
      return Promise.reject(new Error("Unavailable"));
    }
    return reads === 2 ? stale.promise : Promise.resolve(result(2, "alice"));
  });
  store.subscribe(url, () => undefined);
  store.invalidate([identity]);
  await store.fetch(url);
  store.invalidate([identity]);
  await Promise.resolve();
  store.invalidate([identity]);
  stale.resolve(result(1, "alice"));
  await store.fetch(url);
  await Bun.sleep(0);
  expect(reads).toBe(3);
  expect(store.snapshot(url).data).toBe(2);
});

test("a loader seed reaches a browser client on another base by its path, once", () => {
  const server = new QueryStore(undefined, undefined);
  const load = async () => result("Alice", "alice");
  const serverReference = {
    client: server,
    path: "/cards",
    url: "http://api.internal/cards",
    load,
  };
  const serverKey = server.readKey(serverReference, { query: { take: 5 } });
  server.observe(serverKey, result("Alice", "alice"), server.generation());

  const browser = new QueryStore("https://app.example", undefined);
  browser.hydrate(server.dehydrate(), "https://app.example");
  const browserReference = {
    client: browser,
    path: "/cards",
    url: "https://app.example/api/cards",
    load,
  };
  const browserKey = browser.readKey(browserReference, { query: { take: 5 } });
  // A second read of the same path in this store, through another API client and base.
  const otherApi = new QueryStore("https://app.example", undefined);
  const secondKey = browser.readKey(
    { ...browserReference, client: otherApi, url: "https://other.example/cards" },
    { query: { take: 5 } }
  );

  expect(browser.snapshot(browserKey).data).toBe("Alice");
  expect(browser.snapshot(secondKey).data).toBeUndefined();
});

function navigatingBrowser() {
  const origin = "https://app.example";
  const browser = new QueryStore(origin, undefined);
  const otherApi = new QueryStore(origin, undefined);
  let gets = 0;
  const read = (client: QueryStore, readUrl: string) => {
    const reference = {
      client,
      path: "/cards",
      url: readUrl,
      load: () => {
        gets += 1;
        return Promise.resolve(result("GET", "alice"));
      },
    };
    const key = browser.readKey(reference, undefined);
    browser.bind(key, reference.load);
    return key;
  };
  return {
    browser,
    gets: () => gets,
    /** The data request of a navigation starts; the returned function delivers its seed. */
    navigate: () => {
      const hydrate = browser.captureHydration();
      return (data: string, seedUrl: string) =>
        hydrate([{ url: seedUrl, path: "/cards", data, identity, local: false }], origin);
    },
    read: () => read(browser, `${origin}/api/cards`),
    readOther: () => read(otherApi, "https://other.example/cards"),
    readServer: () => read(otherApi, SERVER_URL),
  };
}

const SERVER_URL = "http://api.internal/cards";

test("a navigation refreshes a read the browser already has from another server base", () => {
  const { browser, gets, navigate, read } = navigatingBrowser();
  navigate()("old", SERVER_URL);
  const key = read();
  let published = 0;
  browser.subscribe(key, () => {
    published += 1;
  });
  navigate()("new", SERVER_URL);
  expect(browser.snapshot(key).data).toBe("new");
  expect(published).toBe(1);
  expect(browser.snapshot(read()).data).toBe("new");
  expect(gets()).toBe(0);
});

test("a navigation seed older than an invalidation never replaces the read", async () => {
  const { browser, gets, navigate, read } = navigatingBrowser();
  navigate()("old", SERVER_URL);
  const key = read();
  browser.subscribe(key, () => undefined);
  const deliver = navigate();
  browser.invalidate([identity]);
  await browser.fetch(key);
  deliver("before the write", SERVER_URL);
  expect(browser.snapshot(read()).data).toBe("GET");
  expect(gets()).toBe(1);
});

test("a navigation seed older than a local cache.update never replaces the read", () => {
  const { browser, navigate, read } = navigatingBrowser();
  navigate()("old", SERVER_URL);
  const key = read();
  const deliver = navigate();
  const projection = browser.begin();
  browser.update(projection, key, () => "optimistic");
  deliver("before the write", SERVER_URL);
  expect(browser.snapshot(read()).data).toBe("optimistic");
  browser.finish(projection, "error");
  expect(browser.snapshot(read()).data).toBe("old");
});

test("a navigation seed requested before a committed write never replaces its result", async () => {
  const { browser, navigate, read } = navigatingBrowser();
  navigate()("old", SERVER_URL);
  const key = read();
  const deliver = navigate();
  const projection = browser.begin();
  browser.update(projection, key, () => "optimistic");
  browser.finish(projection, "success");
  await browser.fetch(key);
  deliver("before the write", SERVER_URL);
  expect(browser.snapshot(read()).data).toBe("GET");
});

test("a navigation seed fetched during a pending write yields to its optimistic data", () => {
  const { browser, navigate, read } = navigatingBrowser();
  navigate()("old", SERVER_URL);
  const key = read();
  const projection = browser.begin();
  browser.update(projection, key, () => "optimistic");
  navigate()("before the commit", SERVER_URL);
  expect(browser.snapshot(read()).data).toBe("optimistic");
});

test("a navigation seed makes a read of unknown origin fetch again, not take its data", async () => {
  const { browser, gets, navigate, read } = navigatingBrowser();
  const key = read();
  await browser.fetch(key);
  browser.subscribe(key, () => undefined);
  navigate()("maybe another API", SERVER_URL);
  expect(browser.snapshot(key).data).toBe("GET");
  await browser.fetch(key);
  expect(gets()).toBe(2);
});

test("a navigation never gives one API's data to another with the same path", async () => {
  const { browser, gets, navigate, read, readOther } = navigatingBrowser();
  navigate()("old", SERVER_URL);
  const key = read();
  const other = readOther();
  await browser.fetch(other);
  navigate()("new", SERVER_URL);
  expect(browser.snapshot(read()).data).toBe("new");
  expect(browser.snapshot(readOther()).data).toBe("GET");
  navigate()("from the other API", "http://other.internal/cards");
  expect(browser.snapshot(key).data).toBe("new");
  expect(gets()).toBe(1);
});

test("a read its own GET answered no longer trusts the seed it first adopted", async () => {
  const { browser, gets, navigate, read } = navigatingBrowser();
  navigate()("from the other API", "http://other.internal/cards");
  const key = read();
  browser.invalidate([identity]);
  await browser.fetch(key);
  navigate()("from the other API", "http://other.internal/cards");
  expect(browser.snapshot(key).data).toBe("GET");
  await browser.fetch(key);
  expect(gets()).toBe(2);
});

test("a navigation seed never cancels a revalidation without another read", async () => {
  const { browser, gets, navigate, read } = navigatingBrowser();
  navigate()("old", SERVER_URL);
  const key = read();
  browser.invalidate([identity]);
  const deliver = navigate();
  const get = browser.fetch(key);
  deliver("cached page", SERVER_URL);
  await get;
  await browser.fetch(key);
  expect(browser.snapshot(key).data).toBe("GET");
  expect(gets()).toBe(2);
});

test("a navigation refreshes both the server URL's own read and the one on another base", () => {
  const { browser, navigate, read, readServer } = navigatingBrowser();
  navigate()("old", SERVER_URL);
  const key = read();
  const direct = readServer();
  navigate()("new", SERVER_URL);
  expect(browser.snapshot(direct).data).toBe("new");
  expect(browser.snapshot(key).data).toBe("new");
});

test("a read whose GET is in flight keeps its response over another API's seed", async () => {
  const { browser, navigate, read } = navigatingBrowser();
  const key = read();
  const get = browser.fetch(key);
  navigate()("from the other API", "http://other.internal/cards");
  read();
  await get;
  expect(browser.snapshot(read()).data).toBe("GET");
});

test("a navigation seed on the browser's own base leaves other APIs alone", async () => {
  const { browser, gets, navigate, read, readOther } = navigatingBrowser();
  const key = read();
  await browser.fetch(key);
  const other = readOther();
  await browser.fetch(other);
  navigate()("new", key);
  expect(browser.snapshot(read()).data).toBe("new");
  await browser.fetch(other);
  expect(browser.snapshot(readOther()).data).toBe("GET");
  expect(gets()).toBe(2);
});

test("a document handoff streamed late never replaces a newer browser read", () => {
  const blocks: { data: unknown; session: string }[] = [];
  const { browser, read } = browserReading(blocks);
  const key = read();
  browser.observe(key, result("GET", "alice"), browser.generation());
  blocks.push({ data: "late", session: "alice" });
  browser.readKey(
    {
      client: browser,
      path: "/other",
      url: "https://app.example/api/other",
      load: async () => result(0, "alice"),
    },
    undefined
  );
  expect(browser.snapshot(read()).data).toBe("GET");
});

function browserReading(blocks: { data: unknown; session: string }[]) {
  const browser = new QueryStore("https://app.example", undefined);
  browser.receiveFrom(() =>
    blocks.splice(0).map(({ data, session }) => ({
      data,
      identity: { ...identity, session },
      path: "/cards",
    }))
  );
  const read = () =>
    browser.readKey(
      {
        client: browser,
        path: "/cards",
        url: "https://app.example/api/cards",
        load: async () => result("GET", "alice"),
      },
      undefined
    );
  return { browser, read };
}

test("a document handoff an invalidation predates is not adopted, even unread", () => {
  const { browser, read } = browserReading([{ data: "Before", session: "alice" }]);
  browser.invalidate([identity]);
  expect(browser.snapshot(read()).data).toBeUndefined();
});

test("a document handoff of an unrelated read survives an invalidation", () => {
  const { browser, read } = browserReading([{ data: "Alice", session: "alice" }]);
  browser.invalidate([{ id: "board.columns", scope: {} }]);
  expect(browser.snapshot(read()).data).toBe("Alice");
});

test("a session change discards the previous session's queued handoffs", () => {
  const browser = new QueryStore("https://app.example", undefined);
  browser.receive([{ data: "Alice", identity, path: "/cards" }]);
  browser.observe(`${url}/session`, result("Bob", "bob"), browser.generation());
  const key = browser.readKey(
    {
      client: browser,
      path: "/cards",
      url: "https://app.example/api/cards",
      load: async () => result("GET", "bob"),
    },
    undefined
  );
  expect(browser.snapshot(key).data).toBeUndefined();
});

test("a document handoff of another session than the store's is not adopted", () => {
  const { browser, read } = browserReading([{ data: "Alice", session: "alice" }]);
  browser.observe(`${url}/session`, result("Bob", "bob"), browser.generation());
  expect(browser.snapshot(read()).data).toBeUndefined();
});

test("a server read a consumer rendered before it loaded is never handed off", () => {
  const server = new QueryStore(undefined, undefined);
  const key = server.readKey(
    { client: server, path: "/cards", url, load: async () => result("Alice", "alice") },
    undefined
  );
  server.consume(key);
  server.observe(key, result("Alice", "alice"), server.generation());
  server.consume(key);
  expect(server.drainHandoffs()).toEqual([]);
});

test("the page's own cookie, forwarded as tuples or absent, keeps the default variant", () => {
  const load = async () => result([], "a");
  const signedIn = new QueryStore(undefined, "session=alice");
  expect(
    signedIn.readKey(
      { client: signedIn, path: "/cards", url, load },
      { headers: [["Cookie", "session=alice"]] }
    )
  ).toBe(url);
  const anonymous = new QueryStore(undefined, undefined);
  const reference = { client: anonymous, path: "/cards", url, load };
  expect(anonymous.readKey(reference, { headers: { cookie: undefined } })).toBe(url);
  expect(anonymous.readKey(reference, { headers: { cookie: "session=bob" } })).not.toBe(url);
});

test("pending handoffs are bounded, oldest first", () => {
  const browser = new QueryStore("https://app.example", undefined);
  browser.receive(
    Array.from({ length: 101 }, (_, index) => ({
      data: index,
      identity: undefined,
      path: `/cards/${index}`,
    }))
  );
  const read = (index: number) =>
    browser.readKey(
      {
        client: browser,
        path: `/cards/${index}`,
        url: `https://app.example/api/cards/${index}`,
        load: async () => result(0, "a"),
      },
      undefined
    );
  expect(browser.snapshot(read(0)).data).toBeUndefined();
  expect(browser.snapshot(read(100)).data).toBe(100);
});
