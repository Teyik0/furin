import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { SQL } from "bun";
import {
  postgresSyncAdapter,
  postgresSyncNotifier,
} from "../../../../src/server/sync/postgres/index.ts";
import { testSyncAdapterConformance } from "../../../helpers/sync-adapter-conformance.ts";

const databaseUrl = process.env.FURIN_SYNC_POSTGRES_URL;
const describeWithPostgres = databaseUrl === undefined ? describe.skip : describe;
const succeededResponseCheckPattern = /furin_sync_mutations_succeeded_response_check/;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

test("bounds PostgreSQL mutation keys before binding them", async () => {
  const boundValues: unknown[] = [];
  const transaction = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    boundValues.push(...values);
    return Promise.resolve(
      strings.join(" ").includes("pg_try_advisory_xact_lock") ? [{ acquired: true }] : []
    );
  }) as unknown as SQL;
  const sql = {
    begin<Result>(callback: (tx: SQL) => Promise<Result>): Promise<Result> {
      return callback(transaction);
    },
  } as unknown as SQL;
  const adapter = postgresSyncAdapter({ namespace: "bounded-keys", sql });
  const key = `POST:/cards/${"segment/".repeat(500)}:idempotency-key`;
  const principal = "principal";
  const rawMutationKey = `${principal.length}:${principal}${key}`;
  const digest = new Bun.CryptoHasher("sha256").update(rawMutationKey).digest("hex");

  expect(await adapter.beginMutation({ fingerprint: "fingerprint", key, principal })).toMatchObject(
    { kind: "execute" }
  );
  expect(boundValues).toContain(digest);
  expect(boundValues).not.toContain(rawMutationKey);
  expect(boundValues).not.toContain(`bounded-keys:${rawMutationKey}`);
});

test("requests a reset when retention prunes history while changes are read", async () => {
  let retentionCommitted = false;
  const sql = (async (strings: TemplateStringsArray) => {
    const query = strings.join(" ");
    if (query.includes("FROM furin_sync.changes")) {
      await Promise.resolve();
      retentionCommitted = true;
      return [{ cursor: 2, invalidations: [] }];
    }
    return [
      {
        current_cursor: 2,
        oldest_cursor: retentionCommitted ? 2 : 1,
      },
    ];
  }) as unknown as SQL;
  const adapter = postgresSyncAdapter({ namespace: "retention-race", sql });

  expect(await adapter.readChanges({ after: "0", limit: 10 })).toEqual({
    changes: [],
    cursor: "2",
    hasMore: false,
    reset: true,
  });
});

test("queues its notification in the durable completion transaction", async () => {
  const operations: string[] = [];
  const transaction = ((
    strings: TemplateStringsArray
  ): Promise<Array<{ current_cursor?: number; mutation_id?: string }>> => {
    const query = strings.join(" ");
    if (query.includes("SELECT mutation_id FROM furin_sync.mutations")) {
      return Promise.resolve([{ mutation_id: "lease" }]);
    }
    if (query.includes("RETURNING current_cursor")) {
      return Promise.resolve([{ current_cursor: 1 }]);
    }
    if (query.includes("UPDATE furin_sync.mutations")) {
      operations.push("durable-update");
    }
    return Promise.resolve([]);
  }) as unknown as SQL;
  transaction.notify = mock((channel: string, cursor?: string) => {
    operations.push(`notify:${channel}:${cursor}`);
    return Promise.resolve();
  });
  const sql = {
    begin<Result>(callback: (tx: SQL) => Promise<Result>): Promise<Result> {
      return callback(transaction);
    },
  } as unknown as SQL;
  const adapter = postgresSyncAdapter({ namespace: "transactional-notification", sql });

  expect(
    await adapter.completeMutation({
      invalidations: [{ kind: "path", path: "/projects", type: "page" }],
      lease: { id: "lease", key: "mutation", leaseMs: 30_000, principal: "user" },
      response: { body: new Uint8Array(), headers: [], status: 204 },
    })
  ).toEqual({ cursor: "1", kind: "committed" });
  expect(operations).toEqual(["durable-update", `notify:${adapter.notificationChannel}:1`]);
});

test("prunes the journal once every 100 appends instead of on each commit", async () => {
  let cursor = 0;
  let prunes = 0;
  const transaction = ((strings: TemplateStringsArray) => {
    const query = strings.join(" ");
    if (query.includes("RETURNING current_cursor")) {
      cursor += 1;
      return Promise.resolve([{ current_cursor: cursor }]);
    }
    if (query.includes("DELETE FROM furin_sync.changes")) {
      prunes += 1;
    }
    return Promise.resolve([]);
  }) as unknown as SQL;
  transaction.notify = () => Promise.resolve();
  const sql = {
    begin<Result>(callback: (tx: SQL) => Promise<Result>): Promise<Result> {
      return callback(transaction);
    },
  } as unknown as SQL;
  const adapter = postgresSyncAdapter({ namespace: "prune-cadence", sql });
  for (let index = 0; index < 200; index += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: journal cursors are allocated in order.
    await adapter.appendInvalidations([{ kind: "tags", tags: ["board"] }]);
  }
  expect(prunes).toBe(2);
});

test("assertReady() names the journal tables a database is missing and the migration that adds them", async () => {
  const sql = (() =>
    Promise.resolve([
      { missing: "furin_sync.changes" },
      { missing: "furin_sync.changes.principal_hash" },
    ])) as unknown as SQL;
  const adapter = postgresSyncAdapter({ namespace: "readiness", sql });

  await expect(adapter.assertReady()).rejects.toThrow(
    "[furin-sync-postgres] The Sync journal is not ready. Missing, or not readable and writable by the current role: furin_sync.changes, furin_sync.changes.principal_hash. Run `FURIN_SYNC_POSTGRES_URL=<url> bunx --package @teyik0/furin furin-sync-postgres-migrate` (or apply @teyik0/furin/sync/postgres/migration.sql) and grant SELECT, INSERT, UPDATE and DELETE on the furin_sync tables."
  );
});

test("assertReady() resolves when every journal table is readable and writable", async () => {
  const sql = (() => Promise.resolve([])) as unknown as SQL;

  expect(await postgresSyncAdapter({ namespace: "readiness", sql }).assertReady()).toBeUndefined();
});

describeWithPostgres("PostgresSyncAdapter", () => {
  const sql = new SQL(databaseUrl as string);
  const namespace = "postgres-conformance";
  const adapter = postgresSyncAdapter({ namespace, sql });

  beforeAll(async () => {
    const migration = await Bun.file(
      new URL("../../../../src/server/sync/postgres/migration.sql", import.meta.url)
    ).text();
    await sql.unsafe(migration);
  });

  beforeEach(async () => {
    await sql`DELETE FROM furin_sync.changes WHERE namespace IN (${namespace}, 'other-namespace')`;
    await sql`DELETE FROM furin_sync.streams WHERE namespace IN (${namespace}, 'other-namespace')`;
    await sql`DELETE FROM furin_sync.mutations WHERE namespace IN (${namespace}, 'other-namespace')`;
  });

  afterAll(async () => {
    await sql.close();
  });

  testSyncAdapterConformance(() => adapter);

  test("assertReady() resolves on a migrated database", async () => {
    expect(await adapter.assertReady()).toBeUndefined();
  });

  test("assertReady() rejects a role that can only read part of the journal", async () => {
    const role = `furin_readiness_${crypto.randomUUID().replaceAll("-", "")}`;
    await sql.unsafe(`CREATE ROLE ${role}`);
    await sql.unsafe(`GRANT USAGE ON SCHEMA furin_sync TO ${role}`);
    await sql.unsafe(`GRANT SELECT ON furin_sync.streams TO ${role}`);
    await sql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON furin_sync.changes TO ${role}`);
    const connection = await sql.reserve();
    try {
      await connection.unsafe(`SET ROLE ${role}`);
      const restricted = postgresSyncAdapter({ namespace, sql: connection as unknown as SQL });

      await expect(restricted.assertReady()).rejects.toThrow(
        "Missing, or not readable and writable by the current role: furin_sync.mutations, furin_sync.streams."
      );
    } finally {
      await connection.unsafe("RESET ROLE");
      connection.release();
      await sql.unsafe(`DROP OWNED BY ${role}`);
      await sql.unsafe(`DROP ROLE ${role}`);
    }
  });

  test("rejects succeeded mutations without replay data", async () => {
    try {
      await sql`
        INSERT INTO furin_sync.mutations (
          namespace, mutation_key, mutation_id, fingerprint, state,
          lease_expires_at, expires_at
        ) VALUES (
          ${namespace}, 'invalid-succeeded', ${crypto.randomUUID()}, 'fingerprint', 'succeeded',
          clock_timestamp(), clock_timestamp() + interval '1 day'
        )
      `;
      throw new Error("Expected the replay-data constraint to reject the mutation");
    } catch (error) {
      if (!(error instanceof Error)) {
        throw error;
      }
      expect(error.message).toMatch(succeededResponseCheckPattern);
    }
  });

  test("supports mutation keys larger than a PostgreSQL btree entry", async () => {
    const key = Array.from({ length: 300 }, () => crypto.randomUUID()).join(":");
    const response = {
      body: new TextEncoder().encode("created"),
      headers: [["content-type", "text/plain"]] as const,
      status: 201,
    };
    const mutation = await adapter.beginMutation({
      fingerprint: "large-key-fingerprint",
      key,
      principal: "user",
    });
    if (mutation.kind !== "execute") {
      throw new Error("Expected an executable mutation");
    }

    expect(await adapter.renewMutation(mutation.lease)).toBe("renewed");
    expect(
      await adapter.completeMutation({
        invalidations: [],
        lease: mutation.lease,
        response,
      })
    ).toEqual({ cursor: undefined, kind: "committed" });
    expect(
      await adapter.beginMutation({
        fingerprint: "large-key-fingerprint",
        key,
        principal: "user",
      })
    ).toEqual({ kind: "replay", response });
  });

  test("allows one owner and rejects a previous owner after lease takeover", async () => {
    const first = await adapter.beginMutation({
      fingerprint: "fingerprint",
      key: "mutation",
      principal: "user",
    });
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") {
      throw new Error("Expected an executable mutation");
    }
    expect(
      await adapter.beginMutation({
        fingerprint: "fingerprint",
        key: "mutation",
        principal: "user",
      })
    ).toEqual({ kind: "conflict", reason: "in-progress" });

    await sql`
      UPDATE furin_sync.mutations
      SET lease_expires_at = clock_timestamp() - interval '1 second'
      WHERE namespace = ${namespace}
    `;
    expect(
      await adapter.beginMutation({
        fingerprint: "other-fingerprint",
        key: "mutation",
        principal: "user",
      })
    ).toEqual({ kind: "conflict", reason: "payload-mismatch" });
    const replacement = await adapter.beginMutation({
      fingerprint: "fingerprint",
      key: "mutation",
      principal: "user",
    });
    expect(replacement.kind).toBe("execute");
    expect(await adapter.renewMutation(first.lease)).toBe("lost");
    expect(
      await adapter.completeMutation({
        invalidations: [],
        lease: first.lease,
        response: { body: new Uint8Array(), headers: [], status: 204 },
      })
    ).toEqual({ kind: "lost" });
  });

  test("keeps namespaces isolated", async () => {
    const other = postgresSyncAdapter({ namespace: "other-namespace", sql });
    const mutation = await adapter.beginMutation({
      fingerprint: "fingerprint",
      key: "mutation",
      principal: "user",
    });
    expect(mutation.kind).toBe("execute");
    expect(await other.currentCursor()).toBe("0");
    expect(
      await other.beginMutation({
        fingerprint: "fingerprint",
        key: "mutation",
        principal: "user",
      })
    ).toMatchObject({ kind: "execute" });
  });

  test("orders concurrent completions from separate replicas", async () => {
    const replica = postgresSyncAdapter({ namespace, sql });
    const reservations = await Promise.all([
      adapter.beginMutation({ fingerprint: "one", key: "one", principal: "user" }),
      replica.beginMutation({ fingerprint: "two", key: "two", principal: "user" }),
    ]);
    const [first, second] = reservations;
    if (first?.kind !== "execute" || second?.kind !== "execute") {
      throw new Error("Expected two executable mutations");
    }
    const completed = await Promise.all([
      adapter.completeMutation({
        invalidations: [{ kind: "path", path: "/one", type: "page" }],
        lease: first.lease,
        response: { body: new Uint8Array(), headers: [], status: 204 },
      }),
      replica.completeMutation({
        invalidations: [{ kind: "path", path: "/two", type: "page" }],
        lease: second.lease,
        response: { body: new Uint8Array(), headers: [], status: 204 },
      }),
    ]);
    expect(
      completed.flatMap((result) => (result.kind === "committed" ? [result.cursor] : [])).sort()
    ).toEqual(["1", "2"]);
    expect((await adapter.readChanges({ after: "0", limit: 10 })).changes).toHaveLength(2);
  });

  test("wakes another runtime after its durable change is visible", async () => {
    const replicaSql = new SQL(databaseUrl as string);
    const subscriber = postgresSyncNotifier({ namespace, sql: replicaSql });
    let markReady: () => void = () => undefined;
    let receiveCursor: (cursor: string) => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const received = new Promise<string>((resolve) => {
      receiveCursor = (cursor) => {
        if (cursor === "0") {
          markReady();
        } else if (cursor === "1") {
          resolve(cursor);
        }
      };
    });
    const subscription = await subscriber.subscribe(receiveCursor);

    try {
      await withTimeout(ready, 2000, "PostgreSQL listener did not finish its initial catch-up");
      const mutation = await adapter.beginMutation({
        fingerprint: "notification",
        key: "notification",
        principal: "user",
      });
      if (mutation.kind !== "execute") {
        throw new Error("Expected an executable mutation");
      }
      const completion = await adapter.completeMutation({
        invalidations: [{ kind: "path", path: "/notifications", type: "page" }],
        lease: mutation.lease,
        response: { body: new Uint8Array(), headers: [], status: 204 },
      });
      if (completion.kind !== "committed" || completion.cursor === undefined) {
        throw new Error("Expected a committed invalidation");
      }

      expect(await withTimeout(received, 2000, "PostgreSQL notification was not delivered")).toBe(
        "1"
      );

      const replica = postgresSyncAdapter({ namespace, sql: replicaSql });
      expect(await replica.readChanges({ after: "0", limit: 10 })).toMatchObject({
        changes: [
          {
            cursor: "1",
            invalidations: [{ kind: "path", path: "/notifications", type: "page" }],
          },
        ],
        cursor: "1",
      });
    } finally {
      await subscription.unsubscribe();
      await replicaSql.close();
    }
  });
});
