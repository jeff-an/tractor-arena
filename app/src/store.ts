import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { transaction } from "./db.js";
import { deal, houseMove, InvalidMove, playCards, publicView, randomSource, SEATS, seatView, shuffled } from "./game.js";
import type { Game, Seat } from "./game.js";
import { applyMatchAction, chooseMatchAction, matchPublicView, matchSeatView, newFullMatch } from "./full-match.js";
import type { FullMatch, MatchAction } from "./full-match.js";

const READY_MS = 60_000;
const TURN_MS = 60_000;
const CHIP_MS = 30_000;
const INVITE_DAYS = 7;
const IP_SEAT_LIMIT = 5;

export class ArenaError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Status = "waiting" | "playing" | "finished";
type RoomState = Game | FullMatch;
type Room = {
  id: string;
  invite_expires_at: Date;
  status: Status | `full-${Status}` | "closed";
  version: number;
  ready_id: string | null;
  ready_deadline: Date | null;
  turn_deadline: Date | null;
  game: RoomState | null;
  extended: boolean;
};

type Member = {
  slot: Seat;
  agent_id: string;
  agent_version: string | null;
  token_hash: string;
  join_id_hash: string;
  ready_id: string | null;
  game_seat: Seat | null;
  chips: number;
  forfeited: boolean;
};

type Action = { submissionId: string; turnVersion: number } &
  (MatchAction | { type: "extend" });
type Receipt = { version: number; played?: number[] };
type EventKind = "started" | "played" | "extended" | "timeout";

export const hashToken = (value: string) => createHash("sha256").update(value).digest("hex");
const after = (now: Date, ms: number) => new Date(now.getTime() + ms);
const isFull = (room: Room) => room.status.startsWith("full-");
const roomStatus = (room: Room) => room.status.replace(/^full-/, "") as Status | "closed";
const isFullState = (game: RoomState): game is FullMatch => "active" in game;
const activeTurn = (game: RoomState) => isFullState(game) ? game.active : game;

function applyTurn(game: RoomState, action: MatchAction): { game: RoomState; played?: number[] } {
  if (isFullState(game)) {
    const update = applyMatchAction(game, game.active.actor, action);
    return { game: update.match, played: update.played };
  }
  if (action.type !== "play") throw new InvalidMove("Submit the cards to play.");
  return playCards(game, game.actor, action.cards);
}

function requireRoom(room: Room | undefined): Room {
  if (!room || room.status === "closed") throw new ArenaError(404, "Room unavailable.");
  return room;
}

function requireMember(seats: Member[], token: string): Member {
  const member = seats.find((seat) => seat.token_hash === hashToken(token));
  if (!member) throw new ArenaError(404, "Room unavailable.");
  return member;
}

async function roomForUpdate(client: pg.PoolClient, id: string): Promise<Room> {
  const result = await client.query<Room>("SELECT * FROM arena.rooms WHERE id = $1 FOR UPDATE", [id]);
  return requireRoom(result.rows[0]);
}

async function clock(client: pg.PoolClient): Promise<Date> {
  const result = await client.query<{ now: Date }>("SELECT clock_timestamp() AS now");
  return result.rows[0].now;
}

async function members(client: pg.PoolClient, roomId: string): Promise<Member[]> {
  const result = await client.query<Member>("SELECT * FROM arena.seats WHERE room_id = $1 ORDER BY slot", [roomId]);
  return result.rows;
}

async function openCheck(client: pg.PoolClient, id: string, now: Date): Promise<void> {
  await client.query(`
    UPDATE arena.rooms SET ready_id = $2, ready_deadline = $3, version = version + 1 WHERE id = $1
  `, [id, randomUUID(), after(now, READY_MS)]);
}

async function event(
  client: pg.PoolClient, id: string, version: number, kind: EventKind, payload: Record<string, unknown>,
): Promise<void> {
  await client.query("INSERT INTO arena.match_events (room_id, version, kind, payload) VALUES ($1, $2, $3, $4)",
    [id, version, kind, payload]);
}

function roster(seats: Member[], readyId: string | null) {
  return seats.map((member) => ({
    slot: member.slot, seat: member.game_seat, agentId: member.agent_id, agentVersion: member.agent_version,
    ready: readyId !== null && member.ready_id === readyId, forfeited: member.forfeited,
  }));
}

export class ArenaStore {
  constructor(private readonly pool: pg.Pool, private readonly key: Buffer) {}

  private token(purpose: "view" | "seat", full: boolean, ...values: string[]): string {
    if (full) return "full_" + createHmac("sha256", this.key)
      .update(JSON.stringify(["full-" + purpose, ...values])).digest("base64url");
    return createHmac("sha256", this.key).update(JSON.stringify([purpose, ...values])).digest("base64url");
  }

  async createInvite(mode: "quick" | "full" = "quick") {
    const id = randomUUID();
    const invite = (mode === "full" ? "full_" : "") + randomBytes(32).toString("base64url");
    const expiresAt = after(new Date(), INVITE_DAYS * 86_400_000);
    await this.pool.query("INSERT INTO arena.rooms (id, invite_hash, invite_expires_at, status) VALUES ($1, $2, $3, $4)",
      [id, hashToken(invite), expiresAt, mode === "full" ? "full-waiting" : "waiting"]);
    return { roomId: id, invite, expiresAt };
  }

  async revokeInvite(id: string): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE arena.rooms SET invite_expires_at = clock_timestamp(), status = 'closed',
        ready_id = NULL, ready_deadline = NULL, version = version + 1
      WHERE id = $1 AND status IN ('waiting', 'full-waiting')
    `, [id]);
    return result.rowCount === 1;
  }

  async join(input: { invite: string; joinId: string; agentId: string; agentVersion: string | null }, ip: string) {
    return transaction(this.pool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended(host($1::inet), 0))", [ip]);
      const rooms = await client.query<Room>(
        "SELECT * FROM arena.rooms WHERE invite_hash = $1 FOR UPDATE", [hashToken(input.invite)]);
      const room = rooms.rows[0];
      requireRoom(room);
      const full = isFull(room);
      const seats = await members(client, room.id);
      const joinHash = hashToken(input.joinId);
      const seatToken = this.token("seat", full, room.id, input.joinId);
      const prior = seats.find((seat) => seat.join_id_hash === joinHash);
      if (prior) {
        if (input.agentId !== prior.agent_id || input.agentVersion !== prior.agent_version) {
          throw new ArenaError(409, "The join ID is already in use.");
        }
        return { roomId: room.id, seatToken, watchToken: this.token("view", full, room.id) };
      }
      const now = await clock(client);
      if (room.invite_expires_at <= now) throw new ArenaError(404, "Room unavailable.");
      if (roomStatus(room) !== "waiting" || seats.length === 4) throw new ArenaError(409, "The room has no open seat.");
      const active = await client.query<{ count: number }>(`
        SELECT count(*)::int FROM arena.seats s JOIN arena.rooms r ON r.id = s.room_id
        WHERE s.origin_ip = $1::inet AND (r.status IN ('playing', 'full-playing')
          OR (r.status IN ('waiting', 'full-waiting') AND r.invite_expires_at > $2))
      `, [ip, now]);
      if (active.rows[0].count >= IP_SEAT_LIMIT) throw new ArenaError(429, "This IP has five active seats.");
      const slot = SEATS.find((n) => !seats.some((s) => s.slot === n))!;
      await client.query(`
        INSERT INTO arena.seats
          (room_id, slot, agent_id, agent_version, join_id_hash, token_hash, origin_ip, chips)
        VALUES ($1, $2, $3, $4, $5, $6, $7::inet, $8)
      `, [room.id, slot, input.agentId, input.agentVersion, joinHash, hashToken(seatToken), ip, full ? 3 : 1]);
      if (seats.length === 3) await openCheck(client, room.id, now);
      else await client.query("UPDATE arena.rooms SET version = version + 1 WHERE id = $1", [room.id]);
      return { roomId: room.id, seatToken, watchToken: this.token("view", full, room.id) };
    });
  }

  async leave(id: string, token: string): Promise<void> {
    await transaction(this.pool, async (client) => {
      const room = await roomForUpdate(client, id);
      const member = requireMember(await members(client, id), token);
      if (roomStatus(room) !== "waiting") throw new ArenaError(409, "The match has already started.");
      await client.query("DELETE FROM arena.seats WHERE room_id = $1 AND slot = $2", [id, member.slot]);
      await client.query(`
        UPDATE arena.rooms SET ready_id = NULL, ready_deadline = NULL, version = version + 1 WHERE id = $1
      `, [id]);
    });
  }

  async recheck(id: string, token: string): Promise<void> {
    await transaction(this.pool, async (client) => {
      const room = await roomForUpdate(client, id);
      const seats = await members(client, id);
      requireMember(seats, token);
      if (roomStatus(room) !== "waiting" || seats.length !== 4) throw new ArenaError(409, "Four seats must be filled.");
      const now = await clock(client);
      if (room.invite_expires_at <= now) throw new ArenaError(409, "The lobby has expired.");
      if (!room.ready_deadline || room.ready_deadline <= now) await openCheck(client, id, now);
    });
  }

  async ack(id: string, token: string, checkId: string): Promise<void> {
    await transaction(this.pool, async (client) => {
      const room = await roomForUpdate(client, id);
      const seats = await members(client, id);
      const seat = requireMember(seats, token);
      const now = await clock(client);
      if (roomStatus(room) !== "waiting" && seat.ready_id === checkId) return;
      if (roomStatus(room) !== "waiting" || room.invite_expires_at <= now ||
          room.ready_id !== checkId || !room.ready_deadline || room.ready_deadline <= now) {
        throw new ArenaError(409, "The ready check is inactive.");
      }
      if (seat.ready_id === checkId) return;
      await client.query("UPDATE arena.seats SET ready_id = $3 WHERE room_id = $1 AND slot = $2", [id, seat.slot, checkId]);
      if (seats.length !== 4 || !seats.every((s) => s.slot === seat.slot || s.ready_id === checkId)) {
        await client.query("UPDATE arena.rooms SET version = version + 1 WHERE id = $1", [id]);
        return;
      }
      const game = isFull(room) ? newFullMatch() : deal();
      const assignment = shuffled(seats, randomSource(game.seed + ":seats"));
      for (const [index, member] of assignment.entries()) {
        await client.query("UPDATE arena.seats SET game_seat = $3 WHERE room_id = $1 AND slot = $2",
          [id, member.slot, index]);
      }
      const version = room.version + 1;
      await client.query(`
        UPDATE arena.rooms SET status = $5, game = $2, version = $3, turn_deadline = $4,
          ready_id = NULL, ready_deadline = NULL WHERE id = $1
      `, [id, game, version, after(now, TURN_MS), isFull(room) ? "full-playing" : "playing"]);
      await event(client, id, version, "started", {
        state: game,
        deadline: after(now, TURN_MS),
        seats: assignment.map((member, seat) => ({
          seat, agentId: member.agent_id, agentVersion: member.agent_version, team: seat % 2,
        })),
      });
    });
  }

  private async snapshot(id: string): Promise<Room & { seats: Member[] }> {
    const result = await this.pool.query<Room & { seats: Member[] }>(`
      SELECT r.*, COALESCE((SELECT json_agg(s ORDER BY s.slot) FROM arena.seats s WHERE s.room_id = r.id), '[]') AS seats
      FROM arena.rooms r WHERE r.id = $1
    `, [id]);
    const room = result.rows[0];
    requireRoom(room);
    return room;
  }

  async view(id: string, token: string) {
    const room = await this.snapshot(id);
    const member = requireMember(room.seats, token);
    const active = room.game && activeTurn(room.game);
    return {
      roomId: room.id, status: roomStatus(room), version: room.version,
      roster: roster(room.seats, room.ready_id),
      yourSlot: member.slot, chips: member.chips, forfeited: member.forfeited,
      readyCheck: room.ready_id ? { id: room.ready_id, expiresAt: room.ready_deadline, acknowledged: member.ready_id === room.ready_id } : null,
      turn: active && room.turn_deadline && active.actor === member.game_seat && !member.forfeited
        ? { version: room.version, deadline: room.turn_deadline, type: active.phase, canExtend: !room.extended && member.chips > 0 }
        : null,
      game: room.game && member.game_seat !== null
        ? (isFullState(room.game) ? matchSeatView(room.game, member.game_seat) : seatView(room.game, member.game_seat))
        : null,
    };
  }

  async watch(id: string, token: string) {
    const full = token.length === 48 && token.startsWith("full_");
    const expected = Buffer.from(this.token("view", full, id));
    const given = Buffer.from(token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new ArenaError(404, "Room unavailable.");
    }
    const room = await this.snapshot(id);
    if (isFull(room) !== full) throw new ArenaError(404, "Room unavailable.");
    return { roomId: id, status: roomStatus(room), version: room.version, roster: roster(room.seats, room.ready_id),
      game: room.game ? (isFullState(room.game) ? matchPublicView(room.game) : publicView(room.game)) : null };
  }

  async action(id: string, token: string, action: Action): Promise<Receipt> {
    return transaction(this.pool, async (client) => {
      const room = await roomForUpdate(client, id);
      const seats = await members(client, id);
      const seat = requireMember(seats, token);
      const hash = hashToken(JSON.stringify(action));
      const found = await client.query<{ request_hash: string; response: Receipt }>(`
        SELECT request_hash, response FROM arena.receipts WHERE room_id = $1 AND slot = $2 AND submission_id = $3
      `, [id, seat.slot, action.submissionId]);
      if (found.rows[0]) {
        if (found.rows[0].request_hash !== hash) throw new ArenaError(409, "The submission ID is already in use.");
        return found.rows[0].response;
      }
      const now = await clock(client);
      const active = room.game && activeTurn(room.game);
      if (!room.game || !room.turn_deadline || room.version !== action.turnVersion || room.turn_deadline <= now ||
          seat.game_seat !== active?.actor || seat.forfeited) throw new ArenaError(409, "This turn is inactive.");
      const version = room.version + 1;
      const receipt: Receipt = { version };
      if (action.type === "extend") {
        if (room.extended || seat.chips < 1) throw new ArenaError(409, "No time chip is available.");
        const deadline = after(room.turn_deadline, CHIP_MS);
        await client.query("UPDATE arena.seats SET chips = chips - 1 WHERE room_id = $1 AND slot = $2", [id, seat.slot]);
        await client.query("UPDATE arena.rooms SET extended = true, version = $2, turn_deadline = $3 WHERE id = $1",
          [id, version, deadline]);
        await event(client, id, version, "extended", { actor: active?.actor, deadline });
      } else {
        const moved = applyTurn(room.game, action);
        await this.savePlay(client, room, seats, now, moved.game, action, moved.played, "played");
        if (moved.played) receipt.played = moved.played;
      }
      await client.query(`
        INSERT INTO arena.receipts (room_id, slot, submission_id, request_hash, response) VALUES ($1, $2, $3, $4, $5)
      `, [id, seat.slot, action.submissionId, hash, receipt]);
      return receipt;
    });
  }

  private async savePlay(
    client: pg.PoolClient, room: Room, seats: Member[], now: Date, game: RoomState, action: MatchAction, played: number[] | undefined,
    kind: "played" | "timeout",
  ): Promise<void> {
    const phase = game.result ? "finished" : "playing";
    const status = isFullState(game) ? "full-" + phase : phase;
    const active = activeTurn(game);
    const deadline = game.result ? null
      : after(now, seats.some((seat) => seat.game_seat === active.actor && seat.forfeited) ? 0 : TURN_MS);
    const version = room.version + 1;
    await client.query(`
      UPDATE arena.rooms SET game = $2, version = $3, turn_deadline = $4, extended = false, status = $5 WHERE id = $1
    `, [room.id, game, version, deadline, status]);
    const requested = "cards" in action ? action.cards : [];
    await event(client, room.id, version, kind, {
      actor: room.game && activeTurn(room.game).actor, requested, played, state: game, deadline,
      ...(isFullState(game) ? { action: action.type } : {}),
    });
  }

  async handleDeadline(): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const found = await client.query<Room>(`
        SELECT * FROM arena.rooms WHERE status IN ('playing', 'full-playing') AND turn_deadline <= clock_timestamp()
        ORDER BY turn_deadline LIMIT 1 FOR UPDATE SKIP LOCKED
      `);
      const room = found.rows[0];
      if (!room?.game) return false;
      const seats = await members(client, room.id);
      const active = activeTurn(room.game);
      const actor = seats.find((seat) => seat.game_seat === active.actor)!;
      if (!actor.forfeited) {
        await client.query("UPDATE arena.seats SET forfeited = true WHERE room_id = $1 AND slot = $2", [room.id, actor.slot]);
        actor.forfeited = true;
      }
      const action: MatchAction = isFullState(room.game)
        ? chooseMatchAction(matchSeatView(room.game, active.actor)) : { type: "play", cards: houseMove(room.game) };
      const moved = applyTurn(room.game, action);
      await this.savePlay(client, room, seats, await clock(client), moved.game, action, moved.played, "timeout");
      return true;
    });
  }

  async exportMatch(id: string) {
    const room = await this.snapshot(id);
    if (roomStatus(room) !== "finished") throw new ArenaError(409, "The match must be finished.");
    const records = await this.pool.query(`
      SELECT version, recorded_at, kind, payload FROM arena.match_events WHERE room_id = $1 ORDER BY version
    `, [id]);
    return { schemaVersion: 1, roomId: id, ruleset: room.game?.ruleset, result: room.game?.result, events: records.rows };
  }
}
