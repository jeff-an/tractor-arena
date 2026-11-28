import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type pg from "pg";
import { ArenaError, hashToken } from "./room-state.js";

export const USERNAME = /^[a-z0-9][a-z0-9_-]{2,31}$/i;
const derive = promisify<string, Buffer, number, Parameters<typeof scrypt>[3], Buffer>(scrypt);
const cost = { N: 2 ** 17, r: 8, p: 1, maxmem: 160 * 1024 ** 2 };
const dummy = { salt: randomBytes(16), digest: randomBytes(32) };
const common = new Set(["passwordpassword", "123456789012345", "1234567890123456", "qwertyuiopasdfgh"]);
let active = 0;

export type PasswordHash = { salt: Buffer; digest: Buffer };

export function readPassword(value: unknown): string {
  if (typeof value !== "string") throw new ArenaError(400, "A password is required.");
  const normalized = value.normalize("NFC");
  const length = Array.from(normalized).length;
  if (length < 15 || length > 128) throw new ArenaError(400, "Use a password of 15 to 128 characters.");
  return normalized;
}

async function digest(password: string, salt: Buffer): Promise<Buffer> {
  if (active >= 2) throw new ArenaError(429, "Sign-in is busy. Try again shortly.");
  active++;
  try {
    return await derive(password, salt, 32, cost);
  } finally {
    active--;
  }
}

export async function hashPassword(username: string, password: string): Promise<PasswordHash> {
  const lower = password.toLowerCase();
  if (lower === username || lower === username.repeat(2) || common.has(lower) || /^(.)\1+$/su.test(lower)) {
    throw new ArenaError(400, "Choose a less common password.");
  }
  const salt = randomBytes(16);
  return { salt, digest: await digest(password, salt) };
}

export async function matchesPassword(password: string, hash: PasswordHash | undefined): Promise<boolean> {
  const record = hash ?? dummy;
  const equal = timingSafeEqual(record.digest, await digest(password, record.salt));
  return Boolean(hash) && equal;
}

export async function limitPasswordAttempts(pool: pg.Pool, scope: string, scopeId: string, limit: number, seconds: number) {
  const { rows } = await pool.query<{ attempts: number }>(`INSERT INTO arena.password_attempts AS limiter (key, expires_at, attempts)
    VALUES ($1, clock_timestamp() + $2::int * interval '1 second', 1)
    ON CONFLICT (key) DO UPDATE SET
      attempts = CASE WHEN limiter.expires_at <= clock_timestamp() THEN 1 ELSE limiter.attempts + 1 END,
      expires_at = CASE WHEN limiter.expires_at <= clock_timestamp() THEN EXCLUDED.expires_at ELSE limiter.expires_at END
    WHERE limiter.expires_at <= clock_timestamp() OR limiter.attempts < $3 RETURNING attempts`,
  [hashToken(scope + ":" + scopeId), seconds, limit]);
  if (!rows[0]) throw new ArenaError(429, "Too many sign-in attempts. Try again later.");
  if (rows[0].attempts === 1) {
    await pool.query(`DELETE FROM arena.password_attempts WHERE key IN (
      SELECT key FROM arena.password_attempts WHERE expires_at <= clock_timestamp()
      ORDER BY expires_at LIMIT 32 FOR UPDATE SKIP LOCKED)`);
  }
}
