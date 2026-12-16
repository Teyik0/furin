import { expect, mock, test } from "bun:test";
import { treaty } from "@elysia/eden";
import { Elysia } from "elysia";
import { act } from "react";
import { useRouter } from "../../../src/client/link.tsx";
import type { ClientRoute } from "../../../src/client/router/index.ts";
import { furinSync, useInfiniteQuery, useQuery } from "../../../src/client.ts";
import { useDomTests } from "../../support/dom.ts";
import { makeNdjsonResponse } from "../../support/navigation-data.ts";
import { loadInitialMatch, renderRouter } from "../../support/router.ts";

useDomTests();

const identity = { id: "/products", scope: {} };

test("a client navigation refreshes useQuery and useInfiniteQuery when the server reads another API base", async () => {
  let name = "old";
  let gets = 0;
  const app = new Elysia().get("/products", ({ set }) => {
    gets += 1;
    set.headers["x-furin-query"] = JSON.stringify(identity);
    return [name];
  });
  const api = treaty<typeof app>(window.location.origin, {
    fetcher: ((input, init) => app.handle(new Request(input, init))) as typeof fetch,
  }).use(furinSync);
  // What a loader reading `http://api.internal` sends with its page.
  const collectionData = () => ({
    __furinQueries: [
      { data: [name], identity, path: "/products", url: "http://api.internal/products" },
    ],
  });
  let router: ReturnType<typeof useRouter> | undefined;
  function Collection() {
    router = useRouter();
    const { data } = useQuery(api.products.get.live());
    const { pages } = useInfiniteQuery(() => api.products.get.live(), { next: () => false });
    return <main>{`${data?.join()}|${pages.flat().join()}`}</main>;
  }
  function Product() {
    router = useRouter();
    return <main>product</main>;
  }
  const route = (pattern: string, component: () => React.ReactElement): ClientRoute => ({
    load: async () => ({ default: { _route: { __type: "FURIN_ROUTE" } as never, component } }),
    pattern,
    regex: new RegExp(`^${pattern}$`),
  });
  const collection = route("/collection", Collection);
  window.history.replaceState(null, "", "/collection");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock((input: RequestInfo | URL) =>
    Promise.resolve(
      makeNdjsonResponse(String(input).includes("/collection") ? collectionData() : {})
    )
  ) as unknown as typeof fetch;
  const rendered = await renderRouter({
    basePath: "",
    initialData: collectionData(),
    initialMatch: await loadInitialMatch(collection),
    routes: [collection, route("/product", Product)],
    syncPath: undefined,
    wrap: undefined,
  });
  try {
    expect(rendered.container.textContent).toBe("old|old");
    await act(async () => router?.navigate("/product" as string));
    expect(rendered.container.textContent).toBe("product");
    name = "new";
    await act(async () => router?.navigate("/collection" as string));
    expect(rendered.container.textContent).toBe("new|new");
    expect(gets).toBe(0);
  } finally {
    rendered.cleanup();
    globalThis.fetch = originalFetch;
  }
});
