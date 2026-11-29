import { randomUUID } from "node:crypto";
import type pg from "pg";
import { transaction } from "./db.js";
import type { JournalFrame, Mode } from "./maintenance-journal.js";
import { MaintenanceJournal } from "./maintenance-journal.js";
import type { StoredReceipt } from "./room-postgres.js";
import { snapshotColumns } from "./room-postgres.js";
import type { RoomSnapshot } from "./room-state.js";
import { isBattle, PLAYING_STATUSES } from "./room-state.js";

type Fence = { epoch: string | null; last_replayed_epoch: string | null };
const operatorLock = "hashtextextended('arena.match_maintenance.operator', 0)";

export async function postgresFence(db: pg.Pool | pg.PoolClient, forUpdate = false): Promise<Fence> {
  const { rows } = await db.query<Fence>("SELECT epoch, last_replayed_epoch FROM arena.match_maintenance" + (forUpdate ? " FOR UPDATE" : ""));
  if (rows.length !== 1) throw new Error("Missing maintenance control row.");
  return rows[0];
}

export class MatchMaintenance {
  constructor(private readonly pool: pg.Pool, private readonly journal: MaintenanceJournal) {}

  private async exclusive<T>(operate: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{ acquired: boolean }>(`SELECT pg_try_advisory_lock(${operatorLock}) AS acquired`);
      if (!rows[0].acquired) throw new Error("Another maintenance command is running.");
      return await operate();
    } finally {
      // Drop the connection even after an ambiguous SQL failure, which also releases the session lock.
      client.release(true);
    }
  }

  async start(): Promise<{ epoch: string; rooms: number }> {
    return this.exclusive(async () => {
      const staged = await transaction(this.pool, async (client) => {
        const guard = await postgresFence(client, true);
        const previous = await this.journal.mode();
        if (guard.epoch) {
          if (!previous || previous.epoch !== guard.epoch) throw new Error("The Redis journal does not match the Postgres fence.");
          if (previous.phase === "frozen") throw new Error("Replay is in progress. Finish replay before starting a new maintenance window.");
          return previous;
        }
        if (previous) {
          if (previous.phase === "active" || (previous.phase === "frozen" && guard.last_replayed_epoch !== previous.epoch)) {
            throw new Error("Redis has a maintenance journal without its Postgres fence.");
          }
          await this.journal.remove(previous);
        }
        const { rows } = await client.query<RoomSnapshot>(`SELECT ${snapshotColumns} FROM arena.rooms r
          WHERE r.status = ANY($1::text[]) ORDER BY r.id`, [PLAYING_STATUSES]);
        // Keep older runtimes from applying incompatible timeouts to battle rooms in Redis.
        const mode: Mode = { epoch: randomUUID(), phase: "pending", rooms: rows.map(({ id }) => id),
          ...(rows.some(isBattle) ? { battle: true } : {}) };
        await this.journal.transition(null, mode);
        for (const room of rows) {
          const { rows: receipts } = await client.query<StoredReceipt>(
            "SELECT slot, submission_id, request_hash, response FROM arena.receipts WHERE room_id = $1", [room.id]);
          await this.journal.seed(mode, room, receipts);
        }
        await client.query("UPDATE arena.match_maintenance SET epoch = $1", [mode.epoch]);
        return mode;
      });
      if (staged.phase === "pending") await this.journal.transition(staged, { ...staged, phase: "active" });
      return { epoch: staged.epoch, rooms: staged.rooms.length };
    });
  }

  async replay(): Promise<{ rooms: number; turns: number }> {
    return this.exclusive(async () => {
      const guard = await postgresFence(this.pool);
      const current = await this.journal.mode();
      if (!guard.epoch) {
        if (!current) return { rooms: 0, turns: 0 };
        if (current.phase !== "pending" && !(current.phase === "frozen" && guard.last_replayed_epoch === current.epoch)) {
          throw new Error("Redis has a maintenance journal without its Postgres fence.");
        }
        await this.journal.remove(current);
        return { rooms: 0, turns: 0 };
      }
      if (!current || current.epoch !== guard.epoch) throw new Error("The Redis journal does not match the Postgres fence.");
      let turns = 0;
      if (current.phase === "active") {
        // Copy the durable prefix while games continue. The final pass after freezing only copies the tail.
        for (const roomId of current.rooms) turns += await this.replayRoom(current, roomId);
      }
      const frozen: Mode = { ...current, phase: "frozen" };
      if (current.phase !== "frozen") await this.journal.transition(current, frozen);
      for (const roomId of frozen.rooms) turns += await this.replayRoom(frozen, roomId);
      const released = await this.pool.query("UPDATE arena.match_maintenance SET epoch = NULL, last_replayed_epoch = $1 WHERE epoch = $1",
        [frozen.epoch]);
      if (released.rowCount !== 1) throw new Error("The Postgres maintenance fence changed during replay.");
      await this.journal.remove(frozen);
      return { rooms: frozen.rooms.length, turns };
    });
  }

  private async replayRoom(mode: Mode, roomId: string): Promise<number> {
    const [base, final] = await this.journal.versions(mode, roomId);
    const readVersion = await this.pool.query<{ version: number }>("SELECT version FROM arena.rooms WHERE id = $1", [roomId]);
    const initial = readVersion.rows[0]?.version;
    if (initial === undefined || initial < base || initial > final) throw new Error("The Postgres room diverged from its maintenance journal.");
    for (let first = initial + 1; first <= final; first += 64) {
      const frames = await this.journal.frames(mode, roomId, first, Math.min(first + 63, final));
      await transaction(this.pool, async (client) => {
        await client.query("SELECT set_config('arena.replay_epoch', $1, true)", [mode.epoch]);
        const { rows } = await client.query<{ version: number }>("SELECT version FROM arena.rooms WHERE id = $1 FOR UPDATE", [roomId]);
        if (rows[0]?.version !== first - 1) throw new Error("The Postgres room changed during replay.");
        await this.applyFrames(client, roomId, frames);
      });
    }
    return final - initial;
  }

  private async applyFrames(client: pg.PoolClient, id: string, frames: JournalFrame[]): Promise<void> {
    const room = frames.at(-1)!.update.room;
    const events = frames.map(({ update, recordedAt }) => ({ version: update.room.version, recorded_at: recordedAt,
      kind: update.kind, payload: update.payload }));
    const receipts = frames.flatMap(({ receipt }) => receipt ? [receipt] : []);
    await client.query(`INSERT INTO arena.match_events (room_id, version, recorded_at, kind, payload)
      SELECT $1, version, recorded_at, kind, payload FROM jsonb_to_recordset($2) AS event(
        version integer, recorded_at timestamptz, kind text, payload jsonb)`, [id, JSON.stringify(events)]);
    if (receipts.length) {
      await client.query(`INSERT INTO arena.receipts (room_id, slot, submission_id, request_hash, response)
        SELECT $1, slot, submission_id, request_hash, response FROM jsonb_to_recordset($2) AS receipt(
          slot smallint, submission_id uuid, request_hash text, response jsonb)`, [id, JSON.stringify(receipts)]);
    }
    await client.query(`UPDATE arena.seats s SET chips = replay.chips, forfeited = replay.forfeited
      FROM jsonb_to_recordset($2) AS replay(slot smallint, chips smallint, forfeited boolean)
      WHERE s.room_id = $1 AND s.slot = replay.slot`, [id, JSON.stringify(room.seats)]);
    await client.query(`UPDATE arena.rooms SET status = $2, game = $3, version = $4, turn_deadline = $5, extended = $6 WHERE id = $1`,
      [id, room.status, room.game, room.version, room.turn_deadline, room.extended]);
  }
}
