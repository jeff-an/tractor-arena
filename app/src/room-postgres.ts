import type pg from "pg";
import type { EventKind, Receipt, TurnUpdate } from "./room-state.js";
import type { TableSeat } from "./game.js";

export type StoredReceipt = { slot: TableSeat; submission_id: string; request_hash: string; response: Receipt };

export const snapshotColumns = `r.*, COALESCE((SELECT json_agg(s ORDER BY s.slot)
  FROM arena.seats s WHERE s.room_id = r.id), '[]') AS seats`;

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
  const { room, changedSeat, kind, payload } = update;
  if (changedSeat) {
    await client.query("UPDATE arena.seats SET chips = $3, forfeited = $4 WHERE room_id = $1 AND slot = $2",
      [room.id, changedSeat.slot, changedSeat.chips, changedSeat.forfeited]);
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
