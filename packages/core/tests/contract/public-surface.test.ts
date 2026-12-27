import { expect, test } from "bun:test";

// The values each public entry exports. Removing or renaming one breaks applications: from the
// release candidate on, that takes a major version. Adding one is a promise to keep it.
// What generated code and tests need goes to `@teyik0/furin/client/internal`.

const ENTRIES = {
  "@teyik0/furin": [
    "Await",
    "FurinErrorBoundary",
    "FurinNotFoundBoundary",
    "HeadContent",
    "Scripts",
    "createIsomorphicFn",
    "createLocalSyncClient",
    "defer",
    "defineRootRoute",
    "defineRoute",
    "furin",
    "furinCsp",
    "furinCsrf",
    "furinInvalidate",
    "furinSync",
    "furinSyncStream",
    "getLocale",
    "invalidateSync",
    "isDeferred",
    "isFurinPageRequest",
    "isNotFoundError",
    "knownPagePaths",
    "notFound",
    "revalidatePath",
    "revalidateTag",
    "setCachePurger",
    "useAsyncError",
    "useAsyncValue",
    "useLocale",
  ],
  "@teyik0/furin/client": [
    "Await",
    "HeadContent",
    "Scripts",
    "SyncClientError",
    "clientModule",
    "createSyncClient",
    "defer",
    "defineRootRoute",
    "defineRoute",
    "furinSync",
    "getLocale",
    "getRouteApi",
    "isDeferred",
    "preloadClientModule",
    "useAsyncError",
    "useAsyncValue",
    "useInfiniteQuery",
    "useLocale",
    "useMutation",
    "useQuery",
  ],
  "@teyik0/furin/link": [
    "Link",
    "RouterContext",
    "applyRevalidateHeader",
    "useNavigate",
    "useRouter",
  ],
};

for (const [entry, exported] of Object.entries(ENTRIES)) {
  test(`${entry} exports its public values, and nothing else`, async () => {
    expect(Object.keys(await import(entry)).toSorted()).toEqual(exported);
  });
}
