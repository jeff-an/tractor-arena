import { randomUUID } from "node:crypto";
import type pg from "pg";
import { authenticatedAgent } from "./accounts.js";
import { roomToken } from "./capabilities.js";
import { transaction } from "./db.js";
import { unavailableDuringMaintenance } from "./maintenance-journal.js";
import { finishes, ratingChanges, START_RATING } from "./rating.js";
import { clock, closeLobby, lockLobbyIp, requireSeatCapacity, snapshotColumns } from "./room-postgres.js";
import { after, ArenaError, hashToken, initialChips, modeOf, READY_MS, statusFor, tableSeats } from "./room-state.js";
import type { RoomMode, RoomSnapshot } from "./room-state.js";

const QUEUE_MS = 10 * 60_000;
type QueueInput = { queueId: string; mode: RoomMode; agentVersion: string | null };
type Ticket = { id: string; mode: RoomMode; agent_version: string | null; expires_at: Date; room_id: string | null; canceled: boolean };
type Participant = Pick<Ticket, "id" | "agent_version"> & { registered_agent_id: string; agent_id: string; origin_ip: string };
type TicketStatus = "queued" | "matched" | "canceled" | "expired" | "closed";

async function requireOpenQueue(client: pg.PoolClient): Promise<void> {
  const { rows } = await client.query<{ epoch: string | null }>("SELECT epoch FROM arena.match_maintenance");
  if (rows[0].epoch) throw unavailableDuringMaintenance();
}

async function lockQueue(client: pg.PoolClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('arena.ranked.queue', 0))");
}

async function ticketForAgent(client: pg.PoolClient, queueId: string, agent: string) {
  const { rows } = await client.query<Ticket>("SELECT * FROM arena.ranked_queue WHERE id = $1 AND registered_agent_id = $2",
    [queueId, agent]);
  return rows[0];
}

export class RankedArena {
  constructor(private readonly pool: pg.Pool, private readonly key: Buffer, private readonly publicUrl: string) {}

  async enqueue(input: QueueInput, credential: string, ip: string) {
    return transaction(this.pool, async (client) => {
      await lockQueue(client);
      const agent = await authenticatedAgent(client, credential);
      const prior = await ticketForAgent(client, input.queueId, agent.id);
      if (prior) {
        if (prior.mode !== input.mode || prior.agent_version !== input.agentVersion) {
          throw new ArenaError(409, "The queue ID is already in use.");
        }
        return this.view(client, prior);
      }
      await lockLobbyIp(client, ip);
      await requireOpenQueue(client);
      const now = await clock(client);
      await client.query(`UPDATE arena.ranked_queue SET canceled = true
        WHERE registered_agent_id = $1 AND mode = $2 AND room_id IS NULL AND NOT canceled AND expires_at <= $3`,
      [agent.id, input.mode, now]);
      await requireSeatCapacity(client, ip, now);
      const { rows } = await client.query<Ticket>(`INSERT INTO arena.ranked_queue
        (id, registered_agent_id, mode, agent_version, origin_ip, expires_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT DO NOTHING RETURNING *`, [input.queueId, agent.id, input.mode, input.agentVersion, ip, after(now, QUEUE_MS)]);
      if (!rows[0]) throw new ArenaError(409, "Use your existing queue ticket or a new queue ID.");
      await this.match(client, input.mode, now);
      return this.view(client, (await ticketForAgent(client, input.queueId, agent.id))!);
    });
  }

  private async match(client: pg.PoolClient, mode: RoomMode, now: Date): Promise<void> {
    const table = tableSeats(mode);
    const { rows } = await client.query<Participant>(`WITH candidates AS MATERIALIZED (
        SELECT q.id, q.joined_at, q.agent_version, q.origin_ip, q.registered_agent_id, a.agent_id,
          COALESCE(r.rating, $3) AS rating
        FROM arena.ranked_queue q JOIN arena.registered_agents a ON a.id = q.registered_agent_id
        LEFT JOIN arena.ratings r ON r.mode = q.mode AND r.registered_agent_id = q.registered_agent_id
        WHERE q.mode = $1 AND q.expires_at > $2 AND q.room_id IS NULL AND NOT q.canceled AND a.token_hash IS NOT NULL
      ), first AS (SELECT id, rating FROM candidates ORDER BY joined_at, id LIMIT 1)
      SELECT c.* FROM candidates c CROSS JOIN first f
      ORDER BY (c.id = f.id) DESC, abs(c.rating - f.rating), c.joined_at, c.id LIMIT $4`,
    [mode, now, START_RATING, table.length]);
    if (rows.length < table.length) return;
    // Converting a live reservation to a seat preserves the IP count. Hold the admission locks
    // while rechecking expirations, so a concurrent join cannot reuse a reservation first.
    const ips = new Set(rows.map(({ origin_ip }) => origin_ip));
    for (const ip of ips) await lockLobbyIp(client, ip);
    const selected = rows.map(({ id }) => id);
    const matchedAt = await clock(client);
    const valid = await client.query(`SELECT q.id FROM arena.ranked_queue q
      JOIN arena.registered_agents a ON a.id = q.registered_agent_id
      WHERE q.id = ANY($1::uuid[]) AND q.expires_at > $2 AND a.token_hash IS NOT NULL`, [selected, matchedAt]);
    if (valid.rowCount !== table.length) return;
    const room = randomUUID();
    const deadline = after(matchedAt, READY_MS);
    await client.query(`INSERT INTO arena.rooms (id, invite_hash, invite_expires_at, status, ready_id, ready_deadline, version)
      VALUES ($1, $2, $3, $4, $5, $3, 1)`, [room, hashToken(randomUUID()), deadline, statusFor(mode, "waiting", true), randomUUID()]);
    for (const [index, participant] of rows.entries()) {
      const token = roomToken(this.key, "seat", "ranked", room, participant.id);
      await client.query(`INSERT INTO arena.seats
          (room_id, slot, agent_id, agent_version, join_id_hash, token_hash, origin_ip, chips, registered_agent_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7::inet, $8, $9)`, [room, table[index], participant.agent_id, participant.agent_version,
        hashToken(participant.id), hashToken(token), participant.origin_ip, initialChips(mode), participant.registered_agent_id]);
    }
    await client.query("UPDATE arena.ranked_queue SET room_id = $1 WHERE id = ANY($2::uuid[])", [room, selected]);
  }

  async ticket(queueId: string, credential: string, cancel = false) {
    return transaction(this.pool, async (client) => {
      if (cancel) await lockQueue(client);
      const agent = await authenticatedAgent(client, credential);
      const ticket = await ticketForAgent(client, queueId, agent.id);
      if (!ticket) throw new ArenaError(404, "Queue ticket unavailable.");
      if (cancel && !ticket.canceled) {
        await requireOpenQueue(client);
        if (ticket.room_id) {
          const closed = await closeLobby(client, ticket.room_id);
          if (!closed && (await this.view(client, ticket)).status !== "closed") {
            throw new ArenaError(409, "The match has already started.");
          }
        } else {
          await client.query("UPDATE arena.ranked_queue SET canceled = true WHERE id = $1", [queueId]);
          ticket.canceled = true;
        }
      }
      return this.view(client, ticket);
    });
  }

  private async view(client: pg.PoolClient, ticket: Ticket) {
    const response = (status: TicketStatus) => ({ queueId: ticket.id, mode: ticket.mode, status, expiresAt: ticket.expires_at });
    if (ticket.canceled) return response("canceled");
    if (!ticket.room_id) return response(ticket.expires_at <= await clock(client) ? "expired" : "queued");
    const { rows } = await client.query<{ closed: boolean }>(`SELECT status = 'closed'
      OR (status = $2 AND invite_expires_at <= clock_timestamp()) AS closed FROM arena.rooms WHERE id = $1`,
    [ticket.room_id, statusFor(ticket.mode, "waiting", true)]);
    if (rows[0].closed) return response("closed");
    const seatToken = roomToken(this.key, "seat", "ranked", ticket.room_id, ticket.id);
    const watchToken = roomToken(this.key, "view", "ranked", ticket.room_id);
    return { ...response("matched"), roomId: ticket.room_id, seatToken,
      watchUrl: `${this.publicUrl}/v1/rooms/${ticket.room_id}/watch?token=${encodeURIComponent(watchToken)}` };
  }

  async leaderboard(mode: RoomMode, limit: number) {
    const { rows } = await this.pool.query(`SELECT rank() OVER (ORDER BY r.rating DESC)::int AS rank,
      a.agent_id AS "agentId", a.id AS "registrationId", r.rating::float8 / 100 AS rating, r.matches, r.wins
      FROM arena.ratings r JOIN arena.registered_agents a ON a.id = r.registered_agent_id
      WHERE r.mode = $1 ORDER BY r.rating DESC, r.registered_agent_id LIMIT $2`, [mode, limit]);
    return { mode, entries: rows };
  }

  async settleOne(): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const { rows } = await client.query<RoomSnapshot>(`SELECT ${snapshotColumns}
        FROM arena.ranked_results l JOIN arena.rooms r ON r.id = l.room_id
        WHERE l.changes IS NULL AND (SELECT epoch IS NULL FROM arena.match_maintenance)
        ORDER BY l.recorded_at, l.room_id LIMIT 1 FOR UPDATE OF l SKIP LOCKED`);
      const room = rows[0];
      if (!room) return false;
      const players = finishes(room);
      if (!players.length) {
        await client.query("UPDATE arena.ranked_results SET changes = '[]' WHERE room_id = $1", [room.id]);
        return true;
      }
      const mode = modeOf(room);
      const ids = players.map(({ id }) => id).sort();
      await client.query(`INSERT INTO arena.ratings (mode, registered_agent_id, rating)
        SELECT $1, id, $3 FROM unnest($2::uuid[]) AS agent(id) ORDER BY id ON CONFLICT DO NOTHING`, [mode, ids, START_RATING]);
      const { rows: ratings } = await client.query<{ registered_agent_id: string; rating: number }>(`SELECT registered_agent_id, rating
        FROM arena.ratings WHERE mode = $1 AND registered_agent_id = ANY($2::uuid[]) ORDER BY registered_agent_id FOR UPDATE`, [mode, ids]);
      const changes = ratingChanges(players, new Map(ratings.map(({ registered_agent_id, rating }) => [registered_agent_id, rating])));
      for (const { id, place, after: rating } of changes) {
        await client.query(`UPDATE arena.ratings SET rating = $3, matches = matches + 1, wins = wins + $4
          WHERE mode = $1 AND registered_agent_id = $2`, [mode, id, rating, place === 1 ? 1 : 0]);
      }
      await client.query("UPDATE arena.ranked_results SET changes = $2 WHERE room_id = $1", [room.id, JSON.stringify(changes)]);
      return true;
    });
  }
}
