import type { SQL } from "bun";
import type {
  BeginMutationInput,
  BeginMutationResult,
  ChangePage,
  CompleteMutationInput,
  CompleteMutationResult,
  MutationLease,
  ReadChangesInput,
  StoredResponse,
  SyncAdapter,
  SyncInvalidation,
  SyncNotifier,
  SyncSubscription,
} from "../adapter.ts";
import {
  CHANGE_RETENTION,
  changePage,
  isUnreadableIntegerCursor,
  LEASE_MS,
  MUTATION_TTL_MS,
  mutationDigest,
  resetPage,
} from "../journal-common.ts";
import { journalChange, principalHash, registerPrincipalJournal } from "../principal-journal.ts";
import type { SyncSql, SyncSqlQuery } from "./sql.ts";

const PRUNE_INTERVAL = 100n;
const UNSIGNED_INTEGER_PATTERN = /^\d+$/;
const RECOVERY_RETRY_INITIAL_MS = 250;
const RECOVERY_RETRY_MAX_MS = 32_000;
const CURSOR_CHECK_INTERVAL_MS = 15_000;

export interface PostgresSyncAdapterOptions {
  namespace: string;
  sql: SQL;
}

interface MutationRow {
  expired: boolean;
  fingerprint: string;
  mutation_id: string;
  response_body: Uint8Array | null;
  response_headers: [string, string][] | null;
  response_status: number | null;
  state: "in-progress" | "succeeded";
}

interface CursorRow {
  current_cursor: string | number | bigint;
  oldest_cursor: string | number | bigint;
}

interface ChangeRow {
  cursor: string | number | bigint;
  invalidations: SyncInvalidation[];
  principal_hash: string | null;
}

function notificationChannel(namespace: string): string {
  const digest = new Bun.CryptoHasher("sha256").update(namespace).digest("hex");
  return `furin_sync_${digest.slice(0, 52)}`;
}

async function readCurrentCursor(sql: SyncSqlQuery, namespace: string): Promise<string> {
  const rows = await sql<Pick<CursorRow, "current_cursor">[]>`
    SELECT current_cursor FROM furin_sync.streams WHERE namespace = ${namespace}
  `;
  return String(rows[0]?.current_cursor ?? 0);
}

function storedResponse(row: MutationRow): StoredResponse {
  if (row.response_body === null || row.response_headers === null || row.response_status === null) {
    throw new Error("[furin-sync-postgres] Succeeded mutation has no replay response.");
  }
  return {
    body: new Uint8Array(row.response_body),
    headers: row.response_headers,
    status: row.response_status,
  };
}

export class PostgresSyncAdapter implements SyncAdapter {
  readonly notificationChannel: string;
  readonly publishesNotifications: boolean;
  readonly scope = "distributed" as const;
  private readonly namespace: string;
  private readonly sql: SyncSql;

  constructor(options: { namespace: string; sql: SyncSql; publishNotifications?: false }) {
    if (options.namespace.length === 0) {
      throw new Error("[furin-sync-postgres] namespace must not be empty.");
    }
    this.notificationChannel = notificationChannel(options.namespace);
    this.publishesNotifications = options.publishNotifications !== false;
    this.namespace = options.namespace;
    this.sql = options.sql;
    registerPrincipalJournal(this);
  }

  /** Resolves when the journal tables exist and the current role can read and write them. */
  async assertReady(): Promise<void> {
    const rows = await this.sql<{ missing: string }[]>`
      SELECT relation AS missing
      FROM unnest(ARRAY['furin_sync.mutations', 'furin_sync.streams', 'furin_sync.changes']) AS required(relation)
      CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS needed(privilege)
      GROUP BY relation
      -- A comma-separated privilege list passes when any one is held: check each.
      HAVING bool_and(has_table_privilege(to_regclass(relation), privilege)) IS NOT TRUE
      UNION ALL
      SELECT 'furin_sync.changes.principal_hash'
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = to_regclass('furin_sync.changes')
          AND attname = 'principal_hash'
          AND NOT attisdropped
      )
      ORDER BY missing
    `;
    if (rows.length > 0) {
      throw new Error(
        `[furin-sync-postgres] The Sync journal is not ready. Missing, or not readable and writable by the current role: ${rows.map((row) => row.missing).join(", ")}. Run \`FURIN_SYNC_POSTGRES_URL=<url> bunx --package @teyik0/furin furin-sync-postgres-migrate\` (or apply @teyik0/furin/sync/postgres/migration.sql) and grant SELECT, INSERT, UPDATE and DELETE on the furin_sync tables.`
      );
    }
  }

  beginMutation(input: BeginMutationInput): Promise<BeginMutationResult> {
    return this.sql.begin(async (tx) => {
      const key = mutationDigest(input);
      const [lock] = await tx<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`${this.namespace}:${key}`}, 0)) AS acquired
      `;
      if (!lock?.acquired) {
        return { kind: "conflict", reason: "in-progress" } as const;
      }
      await tx`
        DELETE FROM furin_sync.mutations
        WHERE ctid IN (
          SELECT ctid FROM furin_sync.mutations
          WHERE
            (state = 'succeeded' AND expires_at <= clock_timestamp())
            OR (
              state = 'in-progress'
              AND lease_expires_at <= clock_timestamp()
              AND expires_at <= clock_timestamp()
            )
          LIMIT 100
          FOR UPDATE SKIP LOCKED
        )
      `;
      const rows = await tx<MutationRow[]>`
        SELECT mutation_id, fingerprint, state, response_status, response_headers,
               response_body,
               CASE
                 WHEN state = 'succeeded' THEN expires_at <= clock_timestamp()
                 ELSE lease_expires_at <= clock_timestamp()
               END AS expired
        FROM furin_sync.mutations
        WHERE namespace = ${this.namespace} AND mutation_key = ${key}
        FOR UPDATE
      `;
      const [existing] = rows;
      if (existing && existing.fingerprint !== input.fingerprint) {
        return { kind: "conflict", reason: "payload-mismatch" } as const;
      }
      if (existing && !existing.expired) {
        if (existing.state === "in-progress") {
          return { kind: "conflict", reason: "in-progress" } as const;
        }
        return { kind: "replay", response: storedResponse(existing) } as const;
      }

      const id = crypto.randomUUID();
      await tx`
        INSERT INTO furin_sync.mutations (
          namespace, mutation_key, mutation_id, fingerprint, state,
          lease_expires_at, expires_at, created_at
        ) VALUES (
          ${this.namespace}, ${key}, ${id}, ${input.fingerprint}, 'in-progress',
          clock_timestamp() + (${LEASE_MS} * interval '1 millisecond'),
          clock_timestamp() + (${MUTATION_TTL_MS} * interval '1 millisecond'),
          clock_timestamp()
        )
        ON CONFLICT (namespace, mutation_key) DO UPDATE SET
          mutation_id = EXCLUDED.mutation_id,
          fingerprint = EXCLUDED.fingerprint,
          state = 'in-progress',
          response_status = NULL,
          response_headers = NULL,
          response_body = NULL,
          lease_expires_at = EXCLUDED.lease_expires_at,
          expires_at = EXCLUDED.expires_at,
          created_at = EXCLUDED.created_at,
          completed_at = NULL
      `;
      return {
        kind: "execute",
        lease: { id, key: input.key, leaseMs: LEASE_MS, principal: input.principal },
      } as const;
    });
  }

  async renewMutation(lease: MutationLease): Promise<"lost" | "renewed"> {
    const rows = await this.sql<{ mutation_id: string }[]>`
      UPDATE furin_sync.mutations
      SET lease_expires_at = clock_timestamp() + (${lease.leaseMs} * interval '1 millisecond')
      WHERE namespace = ${this.namespace}
        AND mutation_key = ${mutationDigest(lease)}
        AND mutation_id = ${lease.id}
        AND state = 'in-progress'
        AND lease_expires_at > clock_timestamp()
      RETURNING mutation_id
    `;
    return rows.length === 1 ? "renewed" : "lost";
  }

  completeMutation(input: CompleteMutationInput): Promise<CompleteMutationResult> {
    return this.completeMutationInTransaction(input, true);
  }

  /** Only used on the native transaction that already holds lockMutation's row lock. */
  completeLockedMutation(input: CompleteMutationInput): Promise<CompleteMutationResult> {
    return this.completeMutationInTransaction(input, false);
  }

  private completeMutationInTransaction(
    input: CompleteMutationInput,
    checkExpiration: boolean
  ): Promise<CompleteMutationResult> {
    return this.sql.begin(async (tx) => {
      const key = mutationDigest(input.lease);
      if (!(await this.lockMutationInTransaction(tx, input.lease, checkExpiration))) {
        return { kind: "lost" } as const;
      }

      const cursor =
        input.invalidations.length > 0
          ? await this.appendChangeInTransaction(
              tx,
              input.invalidations,
              principalHash(this, input.lease.principal)
            )
          : undefined;

      await tx`
        UPDATE furin_sync.mutations
        SET state = 'succeeded',
            response_status = ${input.response.status},
            response_headers = ${JSON.stringify(input.response.headers)}::text::jsonb,
            response_body = ${input.response.body},
            completed_at = clock_timestamp(),
            expires_at = clock_timestamp() + (${MUTATION_TTL_MS} * interval '1 millisecond')
        WHERE namespace = ${this.namespace}
          AND mutation_key = ${key}
          AND mutation_id = ${input.lease.id}
      `;
      if (cursor !== undefined && this.publishesNotifications) {
        await tx.notify(this.notificationChannel, cursor);
      }
      return { cursor, kind: "committed" } as const;
    });
  }

  appendInvalidations(
    invalidations: readonly SyncInvalidation[],
    principal?: string
  ): Promise<string> {
    return this.sql.begin(async (tx) => {
      const cursor = await this.appendChangeInTransaction(
        tx,
        invalidations,
        principal === undefined ? null : principalHash(this, principal)
      );
      if (this.publishesNotifications) {
        await tx.notify(this.notificationChannel, cursor);
      }
      return cursor;
    });
  }

  private async appendChangeInTransaction(
    tx: SyncSqlQuery,
    invalidations: readonly SyncInvalidation[],
    principal: string | null
  ): Promise<string> {
    await tx`
      INSERT INTO furin_sync.streams (namespace, current_cursor, oldest_cursor)
      VALUES (${this.namespace}, 0, 0)
      ON CONFLICT (namespace) DO NOTHING
    `;
    const cursors = await tx<{ current_cursor: string | number | bigint }[]>`
      UPDATE furin_sync.streams
      SET current_cursor = current_cursor + 1
      WHERE namespace = ${this.namespace}
      RETURNING current_cursor
    `;
    const cursor = String(cursors[0]?.current_cursor);
    await tx`
      INSERT INTO furin_sync.changes (namespace, cursor, invalidations, principal_hash)
      VALUES (
        ${this.namespace},
        ${cursor},
        ${JSON.stringify(invalidations)}::text::jsonb,
        ${principal}
      )
    `;
    // Retention is a lower bound: readers reset from oldest_cursor, so pruning in batches
    // keeps at most PRUNE_INTERVAL extra rows and spares each commit a DELETE.
    if (BigInt(cursor) % PRUNE_INTERVAL !== 0n) {
      return cursor;
    }
    await tx`
      WITH removed AS (
        DELETE FROM furin_sync.changes
        WHERE namespace = ${this.namespace}
          AND cursor <= GREATEST(0, ${cursor}::bigint - ${CHANGE_RETENTION})
        RETURNING cursor
      )
      UPDATE furin_sync.streams
      SET oldest_cursor = COALESCE((SELECT MAX(cursor) + 1 FROM removed), oldest_cursor)
      WHERE namespace = ${this.namespace}
    `;
    return cursor;
  }

  lockMutation(lease: MutationLease): Promise<boolean> {
    return this.sql.begin((tx) => this.lockMutationInTransaction(tx, lease, true));
  }

  private async lockMutationInTransaction(
    tx: SyncSqlQuery,
    lease: MutationLease,
    checkExpiration: boolean
  ): Promise<boolean> {
    const key = mutationDigest(lease);
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.namespace}:${key}`}, 0))::text`;
    const active = await tx<{ mutation_id: string }[]>`
        SELECT mutation_id FROM furin_sync.mutations
        WHERE namespace = ${this.namespace}
          AND mutation_key = ${key}
          AND mutation_id = ${lease.id}
          AND state = 'in-progress'
          AND (NOT ${checkExpiration} OR lease_expires_at > clock_timestamp())
        FOR UPDATE
      `;
    return active.length > 0;
  }

  async abortMutation(lease: MutationLease): Promise<void> {
    await this.sql`
      DELETE FROM furin_sync.mutations
      WHERE namespace = ${this.namespace}
        AND mutation_key = ${mutationDigest(lease)}
        AND mutation_id = ${lease.id}
        AND state = 'in-progress'
    `;
  }

  currentCursor(): Promise<string> {
    return readCurrentCursor(this.sql, this.namespace);
  }

  async readChanges(input: ReadChangesInput): Promise<ChangePage> {
    const cursorRows = await this.sql<CursorRow[]>`
      SELECT current_cursor, oldest_cursor
      FROM furin_sync.streams WHERE namespace = ${this.namespace}
    `;
    const currentCursor = String(cursorRows[0]?.current_cursor ?? 0);
    if (input.after === undefined) {
      return { changes: [], cursor: currentCursor, hasMore: false, reset: false };
    }
    if (
      isUnreadableIntegerCursor(
        input.after,
        currentCursor,
        String(cursorRows[0]?.oldest_cursor ?? 0)
      )
    ) {
      return resetPage(currentCursor);
    }
    const rows = await this.sql<ChangeRow[]>`
      SELECT cursor, invalidations, principal_hash
      FROM furin_sync.changes
      WHERE namespace = ${this.namespace} AND cursor > ${input.after}::bigint
      ORDER BY cursor ASC
      LIMIT ${input.limit + 1}
    `;
    // Re-read after the changes query to detect retention pruning during that query.
    // react-doctor-disable-next-line react-doctor/server-sequential-independent-await
    const latestCursorRows = await this.sql<CursorRow[]>`
      SELECT current_cursor, oldest_cursor
      FROM furin_sync.streams WHERE namespace = ${this.namespace}
    `;
    const latestOldest = BigInt(latestCursorRows[0]?.oldest_cursor ?? 0);
    if (BigInt(input.after) < latestOldest - 1n) {
      return resetPage(String(latestCursorRows[0]?.current_cursor ?? 0));
    }
    return changePage(
      input.after,
      input.limit,
      rows.map((row) =>
        journalChange(
          { cursor: String(row.cursor), invalidations: row.invalidations },
          row.principal_hash
        )
      )
    );
  }
}

export function postgresSyncAdapter(options: PostgresSyncAdapterOptions): PostgresSyncAdapter {
  return new PostgresSyncAdapter(options);
}

export class PostgresSyncNotifier implements SyncNotifier {
  readonly notificationChannel: string;
  readonly recovery = "self" as const;
  private readonly namespace: string;
  private readonly sql: SQL;

  constructor(options: PostgresSyncAdapterOptions) {
    if (options.namespace.length === 0) {
      throw new Error("[furin-sync-postgres] namespace must not be empty.");
    }
    this.notificationChannel = notificationChannel(options.namespace);
    this.namespace = options.namespace;
    this.sql = options.sql;
  }

  publish(cursor: string): Promise<void> {
    return this.sql.notify(this.notificationChannel, cursor);
  }

  async subscribe(listener: (cursor: string) => void): Promise<SyncSubscription> {
    let active = true;
    let currentCursor: bigint | undefined;
    let recovery: Promise<void> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = RECOVERY_RETRY_INITIAL_MS;
    const emit = (cursor: string) => {
      if (!(active && UNSIGNED_INTEGER_PATTERN.test(cursor))) {
        return;
      }
      const nextCursor = BigInt(cursor);
      if (currentCursor !== undefined && nextCursor <= currentCursor) {
        return;
      }
      currentCursor = nextCursor;
      try {
        listener(cursor);
      } catch {
        // Notifications are best-effort wake-ups; durable recovery reads the change log.
      }
    };
    const scheduleRecovery = () => {
      if (!active || retry) {
        return;
      }
      const delayMs = retryDelayMs;
      retryDelayMs = Math.min(retryDelayMs * 2, RECOVERY_RETRY_MAX_MS);
      retry = setTimeout(() => {
        retry = undefined;
        recover();
      }, delayMs);
      retry.unref?.();
    };
    const recover = () => {
      if (!active || recovery) {
        return;
      }
      if (retry) {
        clearTimeout(retry);
        retry = undefined;
      }
      recovery = readCurrentCursor(this.sql, this.namespace)
        .then((cursor) => {
          retryDelayMs = RECOVERY_RETRY_INITIAL_MS;
          emit(cursor);
        })
        .catch(scheduleRecovery)
        .finally(() => {
          recovery = undefined;
        });
    };
    const subscription = await this.sql.listen(this.notificationChannel, emit, recover);
    const cursorCheck = setInterval(() => {
      if (!retry) {
        recover();
      }
    }, CURSOR_CHECK_INTERVAL_MS);
    cursorCheck.unref?.();
    return {
      unsubscribe: () => {
        active = false;
        clearInterval(cursorCheck);
        if (retry) {
          clearTimeout(retry);
          retry = undefined;
        }
        return subscription.unlisten();
      },
    };
  }
}

export function postgresSyncNotifier(options: PostgresSyncAdapterOptions): PostgresSyncNotifier {
  return new PostgresSyncNotifier(options);
}
