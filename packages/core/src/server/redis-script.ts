import type { RedisClient } from "bun";

// Shared by the Redis Sync adapter and the Redis page cache.

/** Throws unless `namespace` can name Redis keys; `label` prefixes the error. */
export function assertRedisNamespace(namespace: string, label: string): void {
  if (namespace.length === 0) {
    throw new Error(`[${label}] namespace must not be empty.`);
  }
  if (!namespace.isWellFormed()) {
    throw new Error(`[${label}] namespace must contain valid Unicode.`);
  }
}

const shas = new Map<string, string>();

/**
 * Runs a Lua script by its SHA, sending its source only when Redis does not have it cached
 * yet (after a restart or `SCRIPT FLUSH`).
 */
export async function runRedisScript(
  client: RedisClient,
  script: string,
  keys: readonly string[],
  args: readonly string[]
): Promise<unknown> {
  let sha = shas.get(script);
  if (sha === undefined) {
    sha = new Bun.CryptoHasher("sha1").update(script).digest("hex");
    shas.set(script, sha);
  }
  const rest = [String(keys.length), ...keys, ...args];
  try {
    return await client.send("EVALSHA", [sha, ...rest]);
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("NOSCRIPT"))) {
      throw error;
    }
    return await client.send("EVAL", [script, ...rest]);
  }
}
