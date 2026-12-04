import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import type {
  AtomicMutationValue,
  SyncAdapter,
  TransactionalSyncAdapter,
} from "../../../src/server/sync/adapter.ts";
import { furinSync } from "../../../src/server/sync/plugin.ts";

test("an atomic transaction owning the lease is not renewed from another connection", async () => {
  let renewals = 0;
  const base: SyncAdapter = {
    abortMutation: () => Promise.resolve(),
    appendInvalidations: () => Promise.resolve("1"),
    beginMutation: ({ key, principal }) =>
      Promise.resolve({ kind: "execute", lease: { id: "lease", key, leaseMs: 3000, principal } }),
    completeMutation: () => Promise.resolve({ cursor: "1", kind: "committed" }),
    currentCursor: () => Promise.resolve("0"),
    readChanges: () => Promise.reject(new Error("not used")),
    renewMutation: () => {
      renewals += 1;
      return Promise.resolve("renewed");
    },
    scope: "host-local",
  };
  const adapter: TransactionalSyncAdapter<object, "async"> = {
    ...base,
    async executeMutation<T>(
      _lease: unknown,
      callback: (tx: object) => AtomicMutationValue<T> | Promise<AtomicMutationValue<T>>
    ) {
      const { response, value } = await callback({});
      // A transaction longer than the renewal interval, holding the reservation row.
      await Bun.sleep(1300);
      return { cursor: "1", kind: "committed" as const, response, value };
    },
    transactionMode: "async",
  };
  const app = new Elysia()
    .use(furinSync({ adapter, principal: () => "alice" }))
    .post("/slow", ({ mutation }) => mutation(() => ({ done: true })));
  const response = await app.handle(new Request("http://localhost/slow", { method: "POST" }));
  expect(response.status).toBe(200);
  expect(renewals).toBe(0);
});
