import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { authenticatedAgent } from "./accounts.js";
import { capabilityForMode, capabilityFromToken, capabilityOf, requireBattleSetup, roomToken } from "./capabilities.js";
import type { RoomCapability } from "./capabilities.js";
import { transaction } from "./db.js";
import { randomSource, shuffled } from "./game.js";
import { replayEvents, spectatorGame } from "./replay.js";
import type { MatchEvent } from "./replay.js";
import { roomDates } from "./redis-cache.js";
import type { RoomCache } from "./redis-cache.js";
import { MaintenanceJournal, unavailableDuringMaintenance } from "./maintenance-journal.js";
import { clock, closeLobby, event, lockLobbyIp, requireSeatCapacity, saveReceipt, saveTurn, snapshotColumns } from "./room-postgres.js";
import type { StoredReceipt } from "./room-postgres.js";
import {
  activeTurn, after, ArenaError, battleView, canExtendTurn, drawClock, gameSeatView, hashToken, initialChips, isBattle, isRanked, modeOf, planAction, planTimeout,
  PLAYING_STATUSES, READY_MS, requireMember, requireRoom, roomStatus, startGame, statusFor, tableSeats, turnMs, turnReceipt, WAITING_STATUSES,
} from "./room-state.js";
import type { Action, Member, Receipt, Room, RoomMode, RoomSnapshot } from "./room-state.js";
import { decisionRecords } from "./training.js";

const INVITE_DAYS = 7;

async function roomForUpdate(client: pg.PoolClient, id: string): Promise<Room> {
  const result = await client.query<Room>("SELECT * FROM arena.rooms WHERE id = $1 FOR UPDATE", [id]);
  const room = result.rows[0];
  requireRoom(room);
  return room;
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

function roster(seats: Member[], readyId: string | null) {
  return seats.map((member) => ({
    slot: member.slot, seat: member.game_seat, agentId: member.agent_id, agentVersion: member.agent_version,
    ready: readyId !== null && member.ready_id === readyId, forfeited: member.forfeited,
  }));
}

export class ArenaStore {
  private readonly journal?: MaintenanceJournal;

  constructor(private readonly pool: pg.Pool, private readonly key: Buffer, private readonly cache?: RoomCache) {
    if (cache) this.journal = new MaintenanceJournal(cache);
  }

  private async maintenanceMode() {
    const mode = await this.journal?.mode().catch(() => null);
    return mode?.phase === "pending" ? null : mode;
  }

  private async requireLobby(): Promise<void> {
    if (await this.maintenanceMode()) throw unavailableDuringMaintenance();
  }

  async ready(): Promise<void> {
    if (await this.maintenanceMode()) return;
    const { rows } = await this.pool.query<{ epoch: string | null }>("SELECT epoch FROM arena.match_maintenance");
    if (rows[0]?.epoch) throw unavailableDuringMaintenance();
    await this.pool.query("SELECT 1 FROM arena.rooms LIMIT 1");
  }

  async createInvite(mode: RoomMode = "quick") {
    const id = randomUUID();
    const kind = capabilityForMode(mode);
    const invite = (kind ? kind + "_" : "") + randomBytes(32).toString("base64url");
    const expiresAt = after(new Date(), INVITE_DAYS * 86_400_000);
    await this.pool.query("INSERT INTO arena.rooms (id, invite_hash, invite_expires_at, status) VALUES ($1, $2, $3, $4)",
      [id, hashToken(invite), expiresAt, statusFor(mode, "waiting")]);
    return { roomId: id, invite, expiresAt };
  }

  async createBattle(setup: string, mode: RoomMode, games: number) {
    const id = requireBattleSetup(this.key, setup);
    await this.requireLobby();
    const invite = roomToken(this.key, "invite", "battle", id);
    return transaction(this.pool, async (client) => {
      await client.query(`
        INSERT INTO arena.rooms (id, invite_hash, invite_expires_at, status, battle_games)
        VALUES ($1, $2, clock_timestamp() + interval '7 days', $3, $4) ON CONFLICT (id) DO NOTHING
      `, [id, hashToken(invite), statusFor(mode, "waiting", false, true), games]);
      const room = await roomForUpdate(client, id);
      if (!isBattle(room) || modeOf(room) !== mode || room.battle_games !== games) {
        throw new ArenaError(409, "This setup link has already been used with different rules.");
      }
      return { roomId: id, invite, expiresAt: room.invite_expires_at };
    });
  }

  async createOwnedLobby(owner: string, id: string) {
    await this.requireLobby();
    const invite = roomToken(this.key, "invite", "battle", id);
    await this.pool.query(`
      INSERT INTO arena.rooms (id, invite_hash, invite_expires_at, status, battle_games, lobby_owner_id)
      VALUES ($1, $2, clock_timestamp() + interval '7 days', $3, 1, $4) ON CONFLICT (id) DO NOTHING
    `, [id, hashToken(invite), statusFor("full", "waiting", false, true), owner]);
    return this.ownedLobby(owner, id);
  }

  async ownedLobbies(owner: string) {
    await this.requireLobby();
    const { rows } = await this.pool.query<Room>(`
      SELECT id, status, battle_games FROM arena.rooms
      WHERE lobby_owner_id = $1 AND status <> 'closed'
        AND (status <> ALL($2::text[]) OR invite_expires_at > clock_timestamp())
      ORDER BY created_at DESC, id LIMIT 25
    `, [owner, WAITING_STATUSES]);
    return rows.map(room => ({ roomId: room.id, status: roomStatus(room), mode: modeOf(room), games: room.battle_games }));
  }

  private editableRules(room: Room, now: Date) {
    return roomStatus(room) === "waiting" && room.ready_id === null && room.invite_expires_at > now;
  }

  async ownedLobby(owner: string, id: string) {
    const room = await this.snapshot(id);
    if (room.lobby_owner_id !== owner) throw new ArenaError(404, "Lobby unavailable.");
    const now = new Date();
    const canEditRules = this.editableRules(room, now);
    return { ...this.lobbyView(room), canEditRules, canEditFormat: canEditRules && room.seats.length === 0,
      inviteExpiresAt: room.invite_expires_at, watchToken: roomToken(this.key, "view", "battle", id),
      invite: roomStatus(room) === "waiting" && room.invite_expires_at > now
        ? roomToken(this.key, "invite", "battle", id) : null };
  }

  async updateLobbyRules(owner: string, id: string, mode: RoomMode, games: number) {
    await this.requireLobby();
    await transaction(this.pool, async client => {
      const room = await roomForUpdate(client, id);
      if (room.lobby_owner_id !== owner) throw new ArenaError(404, "Lobby unavailable.");
      if (mode === modeOf(room) && games === room.battle_games) return;
      if (!this.editableRules(room, await clock(client))) {
        throw new ArenaError(409, "The rules are locked once the ready check starts.");
      }
      if (mode !== modeOf(room) && (await members(client, id)).length) {
        throw new ArenaError(409, "Set the game format before agents join.");
      }
      await client.query(`UPDATE arena.rooms SET status = $2, battle_games = $3, version = version + 1 WHERE id = $1`,
        [id, statusFor(mode, "waiting", false, true), games]);
    });
    return this.ownedLobby(owner, id);
  }

  async revokeInvite(id: string): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE arena.rooms SET invite_expires_at = clock_timestamp(), status = 'closed',
        ready_id = NULL, ready_deadline = NULL, version = version + 1
      WHERE id = $1 AND status = ANY($2::text[])
    `, [id, WAITING_STATUSES]);
    return result.rowCount === 1;
  }

  async join(input: { invite: string; joinId: string; agentId: string; agentVersion: string | null }, ip: string, credential?: string) {
    await this.requireLobby();
    return transaction(this.pool, async (client) => {
      let accountAgent: string | null = null;
      if (credential) {
        const agent = await authenticatedAgent(client, credential);
        if (agent.agent_id !== input.agentId) throw new ArenaError(403, "The registered agent ID does not match the token.");
        accountAgent = agent.id;
      }
      await lockLobbyIp(client, ip);
      const rooms = await client.query<Room>(
        "SELECT * FROM arena.rooms WHERE invite_hash = $1 FOR UPDATE", [hashToken(input.invite)]);
      const room = rooms.rows[0];
      requireRoom(room);
      if (isRanked(room)) throw new ArenaError(404, "Room unavailable.");
      const mode = modeOf(room);
      const kind = capabilityOf(room);
      const table = tableSeats(mode);
      const seats = await members(client, room.id);
      const joinHash = hashToken(input.joinId);
      const seatToken = roomToken(this.key, "seat", kind, room.id, input.joinId);
      const prior = seats.find((seat) => seat.join_id_hash === joinHash);
      if (prior) {
        if (input.agentId !== prior.agent_id || input.agentVersion !== prior.agent_version ||
            accountAgent !== (prior.registered_agent_id ?? null)) {
          throw new ArenaError(409, "The join ID is already in use.");
        }
        return { roomId: room.id, seatToken, watchToken: roomToken(this.key, "view", kind, room.id) };
      }
      const now = await clock(client);
      if (room.invite_expires_at <= now) throw new ArenaError(404, "Room unavailable.");
      if (roomStatus(room) !== "waiting" || seats.length === table.length) throw new ArenaError(409, "The room has no open seat.");
      await requireSeatCapacity(client, ip, now);
      const slot = table.find((n) => !seats.some((s) => s.slot === n))!;
      await client.query(`
        INSERT INTO arena.seats
          (room_id, slot, agent_id, agent_version, join_id_hash, token_hash, origin_ip, chips, registered_agent_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7::inet, $8, $9)
      `, [room.id, slot, input.agentId, input.agentVersion, joinHash, hashToken(seatToken), ip, initialChips(mode), accountAgent]);
      if (seats.length + 1 === table.length) await openCheck(client, room.id, now);
      else await client.query("UPDATE arena.rooms SET version = version + 1 WHERE id = $1", [room.id]);
      return { roomId: room.id, seatToken, watchToken: roomToken(this.key, "view", kind, room.id) };
    });
  }

  async leave(id: string, token: string): Promise<void> {
    await this.requireLobby();
    await transaction(this.pool, async (client) => {
      const room = await roomForUpdate(client, id);
      const member = requireMember(await members(client, id), token);
      if (roomStatus(room) !== "waiting") throw new ArenaError(409, "The match has already started.");
      if (isRanked(room)) {
        await closeLobby(client, id);
        return;
      }
      await client.query("DELETE FROM arena.seats WHERE room_id = $1 AND slot = $2", [id, member.slot]);
      await client.query(`
        UPDATE arena.rooms SET ready_id = NULL, ready_deadline = NULL, version = version + 1 WHERE id = $1
      `, [id]);
    });
  }

  async recheck(id: string, token: string): Promise<void> {
    await this.requireLobby();
    await transaction(this.pool, async (client) => {
      const room = await roomForUpdate(client, id);
      const seats = await members(client, id);
      requireMember(seats, token);
      if (isRanked(room)) throw new ArenaError(409, "Ranked rooms use a single ready check.");
      const count = tableSeats(modeOf(room)).length;
      if (roomStatus(room) !== "waiting" || seats.length !== count) {
        throw new ArenaError(409, count === 4 ? "Four seats must be filled." : "Five seats must be filled.");
      }
      const now = await clock(client);
      if (room.invite_expires_at <= now) throw new ArenaError(409, "The lobby has expired.");
      if (!room.ready_deadline || room.ready_deadline <= now) await openCheck(client, id, now);
    });
  }

  async ack(id: string, token: string, checkId: string, drawCapable = false, competitionCapable = false): Promise<void> {
    await this.requireLobby();
    const started = await transaction(this.pool, async (client): Promise<RoomSnapshot | undefined> => {
      const room = await roomForUpdate(client, id);
      const seats = await members(client, id);
      const seat = requireMember(seats, token);
      const now = await clock(client);
      if (roomStatus(room) !== "waiting" && seat.ready_id === checkId) return;
      if (roomStatus(room) !== "waiting" || room.invite_expires_at <= now ||
          room.ready_id !== checkId || !room.ready_deadline || room.ready_deadline <= now) {
        throw new ArenaError(409, "The ready check is inactive.");
      }
      if (isBattle(room) && (!drawCapable || !competitionCapable)) {
        throw new ArenaError(409, "This battle requires progressive draw and competition rules.");
      }
      if (seat.ready_id === checkId) return;
      if (competitionCapable && drawCapable) {
        await client.query("UPDATE arena.seats SET ready_id = $3, draw_ready_id = $3, competition_ready_id = $3 WHERE room_id = $1 AND slot = $2",
          [id, seat.slot, checkId]);
      } else if (drawCapable) {
        await client.query("UPDATE arena.seats SET ready_id = $3, draw_ready_id = $3 WHERE room_id = $1 AND slot = $2", [id, seat.slot, checkId]);
      } else {
        await client.query("UPDATE arena.seats SET ready_id = $3 WHERE room_id = $1 AND slot = $2", [id, seat.slot, checkId]);
      }
      const mode = modeOf(room);
      const table = tableSeats(mode);
      if (seats.length !== table.length || !seats.every((s) => s.slot === seat.slot || s.ready_id === checkId)) {
        await client.query("UPDATE arena.rooms SET version = version + 1 WHERE id = $1", [id]);
        return;
      }
      const progressive = isBattle(room) || process.env.ARENA_PROGRESSIVE_DRAW === "1" && drawCapable &&
        seats.every(member => member.slot === seat.slot || member.draw_ready_id === checkId);
      const competition = isBattle(room) || process.env.ARENA_COMPETITION_PLAY === "1" && progressive && competitionCapable &&
        seats.every(member => member.slot === seat.slot || member.competition_ready_id === checkId);
      const game = startGame(mode, progressive, competition);
      const deadline = after(now, turnMs(game));
      const status = statusFor(mode, "playing", isRanked(room), isBattle(room));
      const assignment = shuffled(seats, randomSource(game.seed + ":seats"));
      for (const [index, member] of assignment.entries()) {
        await client.query("UPDATE arena.seats SET game_seat = $3 WHERE room_id = $1 AND slot = $2",
          [id, member.slot, index]);
      }
      const version = room.version + 1;
      await client.query(`
        UPDATE arena.rooms SET status = $5, game = $2, version = $3, turn_deadline = $4,
          ready_id = NULL, ready_deadline = NULL WHERE id = $1
      `, [id, game, version, deadline, status]);
      await event(client, id, version, "started", {
        state: game,
        deadline,
        ...(isRanked(room) ? { ranked: true } : {}),
        seats: assignment.map((member, seat) => ({
          seat, agentId: member.agent_id, agentVersion: member.agent_version,
          ...(table.length === 4 ? { team: seat % 2 } : {}),
          ...(member.registered_agent_id ? { registeredAgentId: member.registered_agent_id } : {}),
        })),
      });
      return { ...room, game, version, status, ready_id: null,
        ready_deadline: null, turn_deadline: deadline,
        seats: assignment.map((member, index) => ({ ...member, game_seat: table[index],
          ready_id: member.slot === seat.slot ? checkId : member.ready_id })).sort((a, b) => a.slot - b.slot) };
    });
    if (started) await this.cache?.save(started);
  }

  private async snapshot(id: string): Promise<RoomSnapshot> {
    const mode = await this.maintenanceMode();
    if (mode) return this.journal!.snapshot(mode, id);
    if (this.cache) {
      const cached = await this.cache.load(id);
      if (cached) {
        // Cache hits still check the current commitment and fence, including when Redis reconnects.
        if (await this.postgresVersion(id) === cached.version) return cached;
      }
    }
    const room = await this.postgresSnapshot(id);
    await this.cache?.save(room);
    return room;
  }

  private async postgresVersion(id: string): Promise<number | null> {
    const { rows } = await this.pool.query<{ version: number | null; epoch: string | null }>(`
      SELECT r.version, m.epoch FROM arena.match_maintenance m LEFT JOIN arena.rooms r ON r.id = $1`, [id]);
    if (rows[0].epoch) throw unavailableDuringMaintenance();
    return rows[0].version;
  }

  // Long polls validate the seat with view() before waiting and whenever this version changes.
  async currentVersion(id: string): Promise<number | null> {
    const mode = await this.maintenanceMode();
    return mode ? this.journal!.currentVersion(mode, id) : this.postgresVersion(id);
  }

  private async postgresSnapshot(id: string): Promise<RoomSnapshot> {
    const { rows } = await this.pool.query<{ epoch: string | null; room: RoomSnapshot | null }>(`
      SELECT m.epoch, to_jsonb(snapshot) AS room FROM arena.match_maintenance m
      LEFT JOIN (SELECT ${snapshotColumns} FROM arena.rooms r WHERE r.id = $1) snapshot ON true`, [id]);
    if (rows[0].epoch) throw unavailableDuringMaintenance();
    const room = rows[0].room ?? undefined;
    requireRoom(room);
    return roomDates(room);
  }

  async view(id: string, token: string) {
    const room = await this.snapshot(id);
    const member = requireMember(room.seats, token);
    const active = room.game && activeTurn(room.game);
    return {
      roomId: room.id, status: roomStatus(room), version: room.version, ...battleView(room),
      roster: roster(room.seats, room.ready_id),
      yourSlot: member.slot, chips: member.chips, forfeited: member.forfeited,
      readyCheck: room.ready_id ? { id: room.ready_id, expiresAt: room.ready_deadline, acknowledged: member.ready_id === room.ready_id } : null,
      turn: active && room.turn_deadline && active.actor === member.game_seat && !member.forfeited
        ? { version: room.version, deadline: room.turn_deadline, type: active.phase,
          canExtend: canExtendTurn(active) && !room.extended && member.chips > 0 }
        : null,
      game: room.game && member.game_seat !== null
        ? { ...gameSeatView(room.game, member.game_seat), ...drawClock(room.game, room.turn_deadline) }
        : null,
    };
  }

  private requireWatchToken(id: string, token: string): RoomCapability {
    const kind = capabilityFromToken(token);
    const expected = Buffer.from(roomToken(this.key, "view", kind, id));
    const given = Buffer.from(token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new ArenaError(404, "Room unavailable.");
    }
    return kind;
  }

  async watch(id: string, token: string) {
    const kind = this.requireWatchToken(id, token);
    const room = await this.snapshot(id);
    if (capabilityOf(room) !== kind) throw new ArenaError(404, "Room unavailable.");
    return { roomId: id, status: roomStatus(room), version: room.version, ...battleView(room), roster: roster(room.seats, room.ready_id),
      game: room.game ? { ...spectatorGame(room.game), ...drawClock(room.game, room.turn_deadline) } : null };
  }

  private lobbyView(room: RoomSnapshot) {
    const { id, version, ready_id, ready_deadline, turn_deadline, seats, game } = room;
    return { roomId: id, version, status: roomStatus(room), ...battleView(room), mode: modeOf(room), ranked: isRanked(room),
      capacity: tableSeats(modeOf(room)).length, readyDeadline: ready_deadline, turnDeadline: turn_deadline,
      roster: roster(seats, ready_id), game: game ? { ...spectatorGame(game), ...drawClock(game, turn_deadline) } : null };
  }

  async lobby(id: string, token: string) {
    const kind = this.requireWatchToken(id, token);
    const room = await this.snapshot(id);
    if (capabilityOf(room) !== kind) throw new ArenaError(404, "Room unavailable.");
    return this.lobbyView(room);
  }

  async lobbyInvitation(token: string) {
    const { rows } = await this.pool.query<Pick<Room, "id" | "status">>(`
      SELECT id, status FROM arena.rooms WHERE invite_hash = $1
        AND invite_expires_at > clock_timestamp() AND status <> 'closed'
    `, [hashToken(token)]);
    const found = rows[0];
    if (!found || found.status.startsWith("ranked-")) throw new ArenaError(404, "Invitation unavailable.");
    const room = await this.snapshot(found.id);
    return { ...this.lobbyView(room), watchToken: roomToken(this.key, "view", capabilityOf(room), room.id),
      inviteExpiresAt: room.invite_expires_at };
  }

  async liveLobbies() {
    const statuses = PLAYING_STATUSES.filter((status) => status.startsWith("ranked-"));
    const { rows } = await this.pool.query<Pick<Room, "id" | "status"> & { created_at: Date | null }>(`
      SELECT id, status, created_at FROM arena.rooms WHERE turn_deadline IS NOT NULL AND status = ANY($1::text[])
      ORDER BY created_at DESC, id LIMIT 25
    `, [statuses]);
    return { rooms: rows.map((room) => ({
      roomId: room.id, mode: modeOf(room), watchToken: roomToken(this.key, "view", "ranked", room.id),
      createdAt: room.created_at,
    })) };
  }

  async replay(id: string, token: string, after: number, limit: number) {
    const kind = this.requireWatchToken(id, token);
    const room = await this.postgresSnapshot(id);
    if (capabilityOf(room) !== kind) throw new ArenaError(404, "Room unavailable.");
    if (roomStatus(room) !== "finished" || !room.game) throw new ArenaError(409, "The match must be finished.");

    const [page, base] = await Promise.all([
      this.pool.query<MatchEvent>(`SELECT version, recorded_at, kind, payload FROM arena.match_events
        WHERE room_id = $1 AND version > $2 ORDER BY version LIMIT $3`, [id, after, limit + 1]),
      after ? this.pool.query<{ state: NonNullable<Room["game"]> }>(`SELECT payload->'state' AS state FROM arena.match_events
        WHERE room_id = $1 AND version <= $2 AND kind <> 'extended' ORDER BY version DESC LIMIT 1`, [id, after]) : undefined,
    ]);
    const events = replayEvents(base?.rows[0]?.state ?? null, page.rows.slice(0, limit));
    return { schemaVersion: 1, roomId: id, ruleset: room.game.ruleset, finalVersion: room.version,
      roster: roster(room.seats, null), result: room.game.result, ...battleView(room), events,
      nextAfter: page.rows.length > limit ? events.at(-1)!.version : null };
  }

  async action(id: string, token: string, action: Action): Promise<Receipt> {
    const mode = await this.maintenanceMode();
    if (mode) return this.journal!.action(mode, id, token, action);
    const applied = await transaction(this.pool, async (client) => {
      const fence = await client.query<{ epoch: string | null }>("SELECT epoch FROM arena.match_maintenance");
      if (fence.rows[0].epoch) throw unavailableDuringMaintenance();
      const room = await roomForUpdate(client, id);
      const seats = await members(client, id);
      const seat = requireMember(seats, token);
      const request_hash = hashToken(JSON.stringify(action));
      const found = await client.query<Pick<StoredReceipt, "request_hash" | "response">>(`
        SELECT request_hash, response FROM arena.receipts WHERE room_id = $1 AND slot = $2 AND submission_id = $3
      `, [id, seat.slot, action.submissionId]);
      if (found.rows[0]) {
        if (found.rows[0].request_hash !== request_hash) throw new ArenaError(409, "The submission ID is already in use.");
        return { receipt: found.rows[0].response, room: undefined };
      }
      const update = planAction({ ...room, seats }, seat, action, await clock(client));
      const receipt = turnReceipt(update);
      await saveTurn(client, update);
      await saveReceipt(client, id, { slot: seat.slot, submission_id: action.submissionId, request_hash, response: receipt });
      return { receipt, room: update.room };
    });
    if (applied.room) await this.cache?.save(applied.room);
    return applied.receipt;
  }

  async handleDeadline(): Promise<boolean> {
    const mode = await this.maintenanceMode();
    if (mode) return this.journal!.handleDeadline(mode);
    const updated = await transaction(this.pool, async (client) => {
      const found = await client.query<Room>(`
        SELECT * FROM arena.rooms WHERE status = ANY($1::text[]) AND turn_deadline <= clock_timestamp()
          AND (SELECT epoch IS NULL FROM arena.match_maintenance)
        ORDER BY turn_deadline LIMIT 1 FOR UPDATE SKIP LOCKED
      `, [PLAYING_STATUSES]);
      const room = found.rows[0];
      if (!room?.game) return undefined;
      const seats = await members(client, room.id);
      const update = planTimeout({ ...room, seats }, await clock(client));
      if (!update) return undefined;
      await saveTurn(client, update);
      return update.room;
    });
    if (!updated) return false;
    await this.cache?.save(updated);
    return true;
  }

  async exportMatch(id: string) {
    const room = await this.postgresSnapshot(id);
    if (roomStatus(room) !== "finished") throw new ArenaError(409, "The match must be finished.");
    const records = await this.pool.query(`
      SELECT version, recorded_at, kind, payload FROM arena.match_events WHERE room_id = $1 ORDER BY version
    `, [id]);
    return { schemaVersion: 1, roomId: id, ruleset: room.game?.ruleset, result: room.game?.result, ...battleView(room), events: records.rows };
  }

  async *exportDecisions(id: string) {
    const room = await this.postgresSnapshot(id);
    if (roomStatus(room) !== "finished") throw new ArenaError(409, "The match must be finished.");
    yield* decisionRecords(room, this.archivedTurns(room));
  }

  private async *archivedTurns(room: Room) {
    let cursor = 0;
    while (cursor < room.version) {
      const { rows } = await this.pool.query<MatchEvent>(`SELECT version, recorded_at, kind, payload FROM arena.match_events
        WHERE room_id = $1 AND version > $2 AND version <= $3 ORDER BY version LIMIT 64`, [room.id, cursor, room.version]);
      if (!rows.length) return;
      yield* rows;
      cursor = rows.at(-1)!.version;
    }
  }
}
