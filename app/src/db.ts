import { readFileSync } from "node:fs";
import pg from "pg";
import type { ClientConfig, PoolClient } from "pg";

function setting(name: string): string | undefined {
  const filename = process.env[name + "_FILE"];
  return filename ? readFileSync(filename, "utf8").trim() : process.env[name];
}

export function dbConfig(): ClientConfig {
  const connectionString = setting("DATABASE_URL");
  if (!connectionString) throw new Error("DATABASE_URL is required.");
  const caPath = process.env.PGSSLROOTCERT;
  if (process.env.ARENA_REQUIRE_TLS === "1" && !caPath) throw new Error("PGSSLROOTCERT is required.");
  if (caPath && ["sslmode", "sslcert", "sslkey", "sslrootcert"].some((key) => new URL(connectionString).searchParams.has(key))) {
    throw new Error("Configure database TLS through PGSSLROOTCERT.");
  }
  return {
    connectionString,
    ssl: caPath ? { ca: readFileSync(caPath, "utf8"), servername: process.env.PGTLS_SERVERNAME,
      rejectUnauthorized: true } : undefined,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
    query_timeout: 6000,
    application_name: "tractor-arena",
  };
}

export function makePool() {
  return new pg.Pool({ ...dbConfig(), max: 8, idleTimeoutMillis: 30_000, allowExitOnIdle: true });
}

export async function transaction<T>(pool: pg.Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      releaseError = rollbackError instanceof Error ? rollbackError : new Error("Rollback failed.");
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

export function signingKey(): Buffer {
  const key = setting("ARENA_SIGNING_KEY");
  if (!key || !/^[a-f0-9]{64}$/i.test(key)) throw new Error("ARENA_SIGNING_KEY must be 32 random hex bytes.");
  return Buffer.from(key, "hex");
}
