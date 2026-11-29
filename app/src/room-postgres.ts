import type pg from "pg";
import type { EventKind, Receipt, TurnUpdate } from "./room-state.js";
import type { TableSeat } from "./game.js";
import { ArenaError, IP_SEAT_LIMIT, PLAYING_STATUSES, WAITING_STATUSES } from "./room-state.js";

export type StoredReceipt = { slot: TableSeat; submission_id: string; request_hash: string; response: Receipt };

export const snapshotColumns = `r.*, COALESCE((SELECT json_agg(s ORDER BY s.slot)
  FROM arena.seats s WHERE s.room_id = r.id), '[]') AS seats`;

export async function clock(client: pg.PoolClient): Promise<Date> {
  const { rows } = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
  return rows[0].now;
}

export async function lockLobbyIp(client: pg.PoolClient, ip: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended(host($1::inet), 0))", [ip]);
}

export async function requireSeatCapacity(client: pg.PoolClient, ip: string, now: Date): Promise<void> {
  const { rows } = await client.query<{ seats: number; pending: number }>(`
    SELECT (SELECT count(*)::int FROM arena.seats s JOIN arena.rooms r ON r.id = s.room_id
      WHERE s.origin_ip = $1::inet AND (r.status = ANY($3::text[])
        OR (r.status = ANY($4::text[]) AND r.invite_expires_at > $2))) AS seats,
      (SELECT count(*)::int FROM arena.ranked_queue q
      WHERE q.origin_ip = $1::inet AND q.room_id IS NULL AND NOT q.canceled AND q.expires_at > $2) AS pending
  `, [ip, now, PLAYING_STATUSES, WAITING_STATUSES]);
  if (rows[0].seats + rows[0].pending >= IP_SEAT_LIMIT) throw new ArenaError(429, "This IP has five active seats.");
}

export async function closeLobby(client: pg.PoolClient, id: string): Promise<boolean> {
  const result = await client.query(`
    UPDATE arena.rooms SET invite_expires_at = clock_timestamp(), status = 'closed',
      ready_id = NULL, ready_deadline = NULL, version = version + 1
    WHERE id = $1 AND status = ANY($2::text[])
  `, [id, WAITING_STATUSES]);
  return result.rowCount === 1;
}

export async function event(client: pg.PoolClient, id: string, version: number, kind: EventKind,
  payload: Record<string, unknown>, at?: string): Promise<void> {
  await client.query(`INSERT INTO arena.match_events (room_id, version, kind, payload, recorded_at)
    VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, clock_timestamp()))`, [id, version, kind, payload, at]);
}

export async function saveReceipt(client: pg.PoolClient, id: string, receipt: StoredReceipt): Promise<void> {
  await client.query(`INSERT INTO arena.receipts (room_id, slot, submission_id, request_hash, response)
    VALUES ($1, $2, $3, $4, $5)`, [id, receipt.slot, receipt.submission_id, receipt.request_hash, receipt.response]);
}

export async function saveTurn(client: pg.PoolClient, update: TurnUpdate, at?: string): Promise<void> {
  const { room, changedSeat, refillChips, kind, payload } = update;
  if (changedSeat) {
    await client.query("UPDATE arena.seats SET chips = $3, forfeited = $4 WHERE room_id = $1 AND slot = $2",
      [room.id, changedSeat.slot, changedSeat.chips, changedSeat.forfeited]);
  }
  if (refillChips !== undefined) {
    await client.query("UPDATE arena.seats SET chips = $2 WHERE room_id = $1", [room.id, refillChips]);
  }
  if (kind === "extended") {
    await client.query("UPDATE arena.rooms SET extended = true, version = $2, turn_deadline = $3 WHERE id = $1",
      [room.id, room.version, room.turn_deadline]);
  } else {
    await client.query(`UPDATE arena.rooms SET game = $2, version = $3, turn_deadline = $4, extended = false, status = $5 WHERE id = $1`,
      [room.id, room.game, room.version, room.turn_deadline, room.status]);
  }
  await event(client, room.id, room.version, kind, payload, at);
}
