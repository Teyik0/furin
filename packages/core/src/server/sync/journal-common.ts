import type { ChangePage, MutationLease, SyncChange } from "./adapter.ts";

/** Changes every built-in journal keeps at least; older cursors recover with a reset. */
export const CHANGE_RETENTION = 1000;
export const LEASE_MS = 30_000;
export const MUTATION_TTL_MS = 24 * 60 * 60 * 1000;

const UNSIGNED_INTEGER_PATTERN = /^\d+$/;

/** Digest of a principal-scoped idempotency key; the length prefix keeps principals apart. */
export function mutationDigest(input: Pick<MutationLease, "key" | "principal">): string {
  return new Bun.CryptoHasher("sha256")
    .update(`${input.principal.length}:${input.principal}${input.key}`)
    .digest("hex");
}

/** No change to replay from `after`: the reader refreshes its authorized reads instead. */
export function resetPage(cursor: string): ChangePage {
  return { changes: [], cursor, hasMore: false, reset: true };
}

/** Whether an integer journal cannot resume from `after`: malformed, future, or pruned. */
export function isUnreadableIntegerCursor(after: string, current: string, oldest: string): boolean {
  return (
    !UNSIGNED_INTEGER_PATTERN.test(after) ||
    BigInt(after) > BigInt(current) ||
    BigInt(after) < BigInt(oldest) - 1n
  );
}

/** The page after `after` from `changes`, read with `limit + 1` to know whether more follow. */
export function changePage(
  after: string,
  limit: number,
  changes: readonly SyncChange[]
): ChangePage {
  const page = changes.slice(0, limit);
  return {
    changes: page,
    cursor: page.at(-1)?.cursor ?? after,
    hasMore: changes.length > limit,
    reset: false,
  };
}
