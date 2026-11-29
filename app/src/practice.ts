import { createHmac, randomUUID } from "node:crypto";
import type pg from "pg";
import { authenticatedAgent } from "./accounts.js";
import { BEDROCK_MODELS } from "./bedrock-model.js";
import type { BedrockChoice } from "./bedrock-model.js";
import { balanceMicros, lockCreditOwner } from "./credits.js";
import { transaction } from "./db.js";
import { cardFace, deal, seatView } from "./game.js";
import type { Game } from "./game.js";
import type { FriendsAction } from "./finding-friends.js";
import { FRIENDS_BENCHMARK_RULES, BENCHMARK_RULES, COMPACT_TIMED_INFERENCE, EXPANDED_BENCHMARK_MODELS, gatewayChoice, timedGatewayModel } from "./gateway-model.js";
import { modelOptions } from "./model-agent.js";
import { UUID, validateString } from "./http.js";
import { usesModelConversation } from "./model-conversation.js";
import type { ModelConversation } from "./model-conversation.js";
import { practiceBotMove } from "./practice-bot.js";
import { activeTurn, advanceGame, ArenaError, gameSeatView, hashToken, houseAction, startGame, tableSeats } from "./room-state.js";
import type { RoomMode, RoomState } from "./room-state.js";

export const PRACTICE_TOKEN = /^practice2?_[A-Za-z0-9_-]{43}$/;
const GATEWAY_MODELS = [
  ...BEDROCK_MODELS,
  ...EXPANDED_BENCHMARK_MODELS.filter(model => model.id === "anthropic/claude-fable-5.2"),
];
const TURN_RESERVE = 1_000_000;
export const TABLE_LIMIT_MICROS = 5_000_000;
const MAX_RECENT_TABLES = 12;
const MAX_OPEN_TABLES = 3;

type Problem = "balance" | "limit" | "provider";
type PracticeGame = Game & { match?: RoomState; format?: RoomMode; modelConversations?: Partial<Record<number, ModelConversation>> };
type PracticeRow = {
  id: string; owner_id: string; agent_id: string | null; agent_name: string | null; runner_version: string | null;
  join_hash: string | null; model: string | null; bedrock: boolean; state: PracticeGame; version: number; connected: boolean;
  canceled: boolean; problem: Problem | null; bot_ready: boolean; claim_id: string | null; claim_until: Date | null;
  reserved_micros: number; spent_micros: number; created_at: Date;
};
type Move = { submissionId: string; turnVersion: number } & FriendsAction;
const FRIEND_FACE = /^(?:[2-9JQKA]|10)[CDHS]$/;
export function practiceMove(input: Record<string, unknown>): Move {
  const submissionId = validateString(input.submissionId, UUID, "submissionId").toLowerCase();
  const turnVersion = input.turnVersion;
  if (typeof turnVersion !== "number" || !Number.isSafeInteger(turnVersion) || turnVersion < 1 || turnVersion > 2_147_483_647) {
    throw new ArenaError(400, "Specify a valid turn version.");
  }
  const { type } = input;
  const receipt = { submissionId, turnVersion };
  if (type === "pass") return { ...receipt, type };
  if (type === "rule" && typeof input.option === "number" && Number.isInteger(input.option) && input.option >= 0 && input.option <= 32) {
    return { ...receipt, type, option: input.option };
  }
  if (type === "call-friend" && (input.occurrence === 1 || input.occurrence === 2)) {
    return { ...receipt, type, face: validateString(input.face, FRIEND_FACE, "face"), occurrence: input.occurrence };
  }
  if ((type === "play" || type === "declare") && Array.isArray(input.cards) && input.cards.length >= 1 &&
      input.cards.length <= (type === "declare" ? 2 : 33) && input.cards.every(card => Number.isInteger(card) && card >= 0 && card <= 107)) {
    return { ...receipt, type, cards: [...input.cards].sort((a, b) => a - b) };
  }
  throw new ArenaError(400, "Specify a valid practice action.");
}
const selectTable = `SELECT g.*, a.agent_id AS agent_name FROM arena.practice_games g
  LEFT JOIN arena.registered_agents a ON a.id = g.agent_id`;
const problems = {
  balance: "Add credits before the next model move.",
  limit: "This table reached its spending limit.",
  provider: "The model could not play. Retry or end this table.",
};

const roomGame = (row: PracticeRow) => row.state.match ?? row.state;
const connected = (row: PracticeRow) => row.state.match ? !row.agent_id || !!row.join_hash : row.connected;

function activeBot(row: PracticeRow, state = roomGame(row)) {
  return connected(row) && !row.canceled && !state.result && activeTurn(state).actor !== 0;
}

async function saveMove(client: pg.PoolClient, row: PracticeRow, state: RoomState, charge = 0,
  conversation?: ModelConversation): Promise<number> {
  const previous = activeTurn(roomGame(row));
  const next = activeTurn(state);
  const { modelConversations: _previous, ...stored } = row.state;
  const prior = previous.seed === next.seed ? row.state.modelConversations : undefined;
  const modelConversations = previous.seed !== next.seed ? undefined
    : conversation ? { ...prior, [previous.actor]: conversation } : prior;
  const game = row.state.match ? { ...stored, match: state } : state;
  const savedState = state.result || !modelConversations ? game : { ...game, modelConversations };
  const { rows: [saved] } = await client.query<{ version: number }>(`
    UPDATE arena.practice_games SET state = $2, version = version + 1, bot_ready = $3,
      updated_at = clock_timestamp(), claim_id = NULL, claim_until = NULL, bedrock_claim_until = NULL, reserved_micros = 0,
      spent_micros = spent_micros + $4
    WHERE id = $1 RETURNING version`, [row.id, savedState, activeBot(row, state), charge]);
  return saved.version;
}

async function pause(client: pg.PoolClient, id: string, problem: Problem): Promise<void> {
  await client.query(`UPDATE arena.practice_games SET problem = $2, bot_ready = false,
    version = version + 1, updated_at = clock_timestamp(), claim_id = NULL, claim_until = NULL, bedrock_claim_until = NULL, reserved_micros = 0
    WHERE id = $1`, [id, problem]);
}

function findTable(row?: PracticeRow): PracticeRow {
  if (!row) throw new ArenaError(404, "Practice table unavailable.");
  return row;
}

export class Practice {
  constructor(private readonly pool: pg.Pool, private readonly signingKey: Buffer,
    private readonly gatewayKey?: string, private readonly choose = gatewayChoice, private readonly bedrock?: BedrockChoice) {}

  get hostedAvailable() { return Boolean(this.bedrock || this.gatewayKey); }
  get models() { return this.bedrock ? BEDROCK_MODELS : this.gatewayKey ? GATEWAY_MODELS : []; }

  private token(purpose: "invite" | "seat", id: string, extra = "", modern = false) {
    const signature = createHmac("sha256", this.signingKey).update(JSON.stringify([modern ? "practice2" : "practice", purpose, id, extra]));
    return (modern ? "practice2_" : "practice_") + signature.digest("base64url");
  }

  async list(owner: string) {
    const { rows } = await this.pool.query<PracticeRow>(selectTable +
      " WHERE g.owner_id = $1 ORDER BY g.created_at DESC LIMIT 20", [owner]);
    return rows.map(row => this.summary(row));
  }

  private summary(row: PracticeRow) {
    return { id: row.id, agent: row.agent_name, model: row.model, status: this.status(row),
      spentMicros: row.spent_micros, createdAt: row.created_at, ...(row.state.format ? { format: row.state.format } : {}) };
  }

  private status(row: PracticeRow) {
    return row.canceled ? "canceled" : roomGame(row).result ? "finished"
      : !connected(row) ? "waiting" : row.problem ? "paused" : "playing";
  }

  async create(owner: string, id: string, agentId: string | null, model: string | null, format?: RoomMode) {
    await transaction(this.pool, async client => {
      await lockCreditOwner(client, owner);
      const existing = await client.query<PracticeRow>(selectTable + " WHERE g.id = $1", [id]);
      const row = existing.rows[0];
      if (row) {
        if (row.owner_id !== owner || row.agent_id !== agentId || row.model !== model || row.state.format !== format) {
          throw new ArenaError(409, "Start a new practice table.");
        }
        return;
      }
      const { rows: [counts] } = await client.query<{ recent: number; open: number }>(`
        SELECT count(*) FILTER (WHERE created_at > clock_timestamp() - interval '1 hour')::int AS recent,
          count(*) FILTER (WHERE NOT canceled AND CASE WHEN state ? 'match' THEN state->'match'->>'result' IS NULL ELSE state->>'phase' <> 'finished' END)::int AS open
        FROM arena.practice_games WHERE owner_id = $1`, [owner]);
      if (counts.recent >= MAX_RECENT_TABLES) throw new ArenaError(429, "Too many new tables. Try again later.");
      if (counts.open >= MAX_OPEN_TABLES) throw new ArenaError(409, "Finish or end one of your open tables first.");
      if (model) {
        if (!this.hostedAvailable) throw new ArenaError(503, "Hosted opponents are unavailable.");
        if (!this.models.some(entry => entry.id === model)) throw new ArenaError(400, "Choose a listed model.");
        if (await balanceMicros(client, owner) < TURN_RESERVE) throw new ArenaError(402, "Add credits to play a hosted model.");
      }
      if (agentId) {
        const found = await client.query(`SELECT 1 FROM arena.registered_agents
          WHERE id = $1 AND owner_id = $2 AND token_hash IS NOT NULL FOR SHARE`, [agentId, owner]);
        if (!found.rowCount) throw new ArenaError(400, "Choose an agent with an active token.");
      }
      const game = deal();
      // Keep the legacy projection idle so older servers can read it safely on rollback.
      const state: PracticeGame = format ? { ...game, format, match: startGame(format, true, true) } : game;
      const isConnected = !format && !agentId;
      await client.query(`INSERT INTO arena.practice_games (id, owner_id, agent_id, invite_hash, model, state, connected, bot_ready, bedrock)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, owner, agentId,
        agentId ? hashToken(this.token("invite", id, "", !!format)) : null, model, state, isConnected, isConnected && game.actor !== 0, Boolean(model && this.bedrock)]);
    });
    return this.view(owner, id);
  }

  async view(owner: string, id: string) {
    const { rows: [row] } = await this.pool.query<PracticeRow>(selectTable + " WHERE g.id = $1 AND g.owner_id = $2", [id, owner]);
    findTable(row);
    return { ...this.summary(row), version: row.version, game: gameSeatView(roomGame(row), 0),
      problem: row.problem ? problems[row.problem] : null, canPlay: !row.agent_id && this.playerTurn(row),
      canResume: !row.canceled && (row.problem === "provider" || row.problem === "balance"),
      invite: row.agent_id && !row.canceled && !roomGame(row).result ? this.token("invite", id, "", !!row.state.format) : null };
  }

  private playerTurn(row: PracticeRow) {
    return this.status(row) === "playing" && activeTurn(roomGame(row)).actor === 0;
  }

  async joinAgent(invite: string, joinId: string, agentId: string, version: string | null, credential: string) {
    return transaction(this.pool, async client => {
      const { rows: [entry] } = await client.query<PracticeRow>(selectTable + " WHERE g.invite_hash = $1 FOR UPDATE OF g",
        [hashToken(invite)]);
      const row = findTable(entry);
      const agent = await authenticatedAgent(client, credential);
      if (agent.id !== row.agent_id || agent.agent_id !== agentId) throw new ArenaError(403, "This seat is reserved for a different agent.");
      const joinHash = hashToken(joinId);
      if (row.join_hash) {
        if (row.join_hash !== joinHash || row.runner_version !== version) throw new ArenaError(409, "Reuse the original runner join ID and version.");
      } else {
        if (row.canceled || roomGame(row).result) throw new ArenaError(409, "This practice table has ended.");
        await client.query(`UPDATE arena.practice_games SET join_hash = $2, runner_version = $3,
          connected = $5, bot_ready = $4, updated_at = clock_timestamp(), version = version + 1 WHERE id = $1`,
        [row.id, joinHash, version, !row.state.format && row.state.actor !== 0, !row.state.format]);
      }
      return { roomId: row.id, seatToken: this.token("seat", row.id, joinHash, !!row.state.format), watchUrl: "/play?table=" + row.id };
    });
  }

  private requireSeat(row: PracticeRow, seatToken: string) {
    if (!row.join_hash || hashToken(seatToken) !== hashToken(this.token("seat", row.id, row.join_hash, !!row.state.format))) {
      throw new ArenaError(404, "Practice table unavailable.");
    }
  }

  async agentView(id: string, seatToken: string) {
    const { rows: [entry] } = await this.pool.query<PracticeRow>(selectTable + " WHERE g.id = $1", [id]);
    const row = findTable(entry);
    this.requireSeat(row, seatToken);
    const status = this.status(row);
    return { roomId: id, status: status === "canceled" ? "finished" : status === "paused" ? "playing" : status, version: row.version,
      roster: [{ slot: 0, seat: 0, agentId: row.agent_name, agentVersion: row.runner_version, ready: true, forfeited: false },
        ...tableSeats(row.state.format ?? "quick").slice(1).map(slot => ({ slot, seat: slot, agentId: "practice-bot-" + slot, agentVersion: row.model, ready: true, forfeited: false }))],
      yourSlot: 0, chips: 0, forfeited: false, readyCheck: null, game: gameSeatView(roomGame(row), 0),
      turn: this.playerTurn(row) ? { version: row.version, deadline: new Date(Date.now() + 60_000), type: activeTurn(roomGame(row)).phase, canExtend: false } : null };
  }

  async currentVersion(id: string): Promise<number | null> {
    const { rows: [row] } = await this.pool.query<{ version: number }>("SELECT version FROM arena.practice_games WHERE id = $1", [id]);
    return row?.version ?? null;
  }

  async move(id: string, actor: { owner: string } | { seatToken: string }, move: Move) {
    return transaction(this.pool, async client => {
      const { rows: [entry] } = await client.query<PracticeRow>(selectTable + " WHERE g.id = $1 FOR UPDATE OF g", [id]);
      const row = findTable(entry);
      if ("owner" in actor) {
        if (row.owner_id !== actor.owner || row.agent_id) throw new ArenaError(404, "Practice table unavailable.");
      } else this.requireSeat(row, actor.seatToken);

      const { submissionId: _, turnVersion, ...action } = move;
      const fingerprint = hashToken(JSON.stringify([turnVersion, action.type === "play" ? action.cards : action]));
      const prior = await client.query<{ fingerprint: string; version: number; played: number[] }>(`
        SELECT fingerprint, version, played FROM arena.practice_receipts WHERE game_id = $1 AND submission_id = $2`,
      [id, move.submissionId]);
      if (prior.rows[0]) {
        if (prior.rows[0].fingerprint !== fingerprint) throw new ArenaError(409, "The submission ID is already in use.");
        return { version: prior.rows[0].version, played: prior.rows[0].played };
      }
      if (!this.playerTurn(row) || row.version !== move.turnVersion) throw new ArenaError(409, "This turn is inactive.");
      const { game, played = [] } = advanceGame(roomGame(row), action);
      const version = await saveMove(client, row, game);
      await client.query(`INSERT INTO arena.practice_receipts (game_id, submission_id, fingerprint, version, played)
        VALUES ($1, $2, $3, $4, $5)`, [id, move.submissionId, fingerprint, version, played]);
      return { version, played };
    });
  }

  async end(owner: string, id: string) {
    const updated = await this.pool.query(`UPDATE arena.practice_games SET canceled = true, bot_ready = false,
      state = state - 'modelConversations',
      version = version + 1, updated_at = clock_timestamp() WHERE id = $1 AND owner_id = $2 AND CASE WHEN state ? 'match' THEN state->'match'->>'result' IS NULL ELSE state->>'phase' <> 'finished' END`, [id, owner]);
    if (!updated.rowCount) throw new ArenaError(404, "Practice table unavailable.");
  }

  async resume(owner: string, id: string) {
    const updated = await this.pool.query(`UPDATE arena.practice_games SET problem = NULL, bot_ready = true, version = version + 1,
      updated_at = clock_timestamp() WHERE id = $1 AND owner_id = $2 AND NOT canceled AND problem IN ('provider','balance')`, [id, owner]);
    if (!updated.rowCount) throw new ArenaError(409, "This table cannot be resumed.");
  }

  private async availableCredits(client: pg.PoolClient, owner: string) {
    const available = await balanceMicros(client, owner);
    const { rows: [{ reserved }] } = await client.query<{ reserved: number }>(`
      SELECT COALESCE(SUM(reserved_micros), 0)::int AS reserved FROM arena.practice_games
      WHERE owner_id = $1 AND reserved_micros > 0`, [owner]);
    return available - reserved;
  }

  async step(hosted: boolean, signal: AbortSignal): Promise<boolean> {
    const work = await transaction(this.pool, async client => {
      const { rows: [row] } = await client.query<PracticeRow>(selectTable + `
        WHERE (g.model IS NOT NULL) = $1 AND (NOT g.bedrock OR $2) AND (
          (NOT g.bedrock AND NOT (g.state ? 'match') AND (
              (g.bot_ready AND NOT g.canceled AND g.claim_id IS NULL) OR g.claim_until <= clock_timestamp()))
          OR ((g.bedrock OR g.state ? 'match') AND (
            (CASE WHEN g.state ? 'match' THEN g.agent_id IS NULL OR g.join_hash IS NOT NULL ELSE g.connected END
              AND NOT g.canceled AND g.claim_id IS NULL AND g.problem IS NULL
              AND CASE WHEN g.state ? 'match' THEN g.state->'match'->>'result' IS NULL
                AND g.state#>>'{match,active,actor}' <> '0'
                ELSE g.state->>'phase' <> 'finished' AND g.state->>'actor' <> '0' END)
            OR g.bedrock_claim_until <= clock_timestamp())))
        ORDER BY g.updated_at LIMIT 1 FOR UPDATE OF g SKIP LOCKED`, [hosted, Boolean(this.bedrock)]);
      if (!row) return undefined;
      if (row.claim_id) {
        await lockCreditOwner(client, row.owner_id);
        await pause(client, row.id, "provider");
        return true;
      }
      const game = roomGame(row);
      const actor = activeTurn(game).actor;
      const reference = houseAction(game);
      const view = gameSeatView(game, actor);
      const options = row.model ? modelOptions(view, reference) : [];
      if (!row.model || options.length === 1) {
        const action = !row.model && !row.state.match && reference.type === "play"
          ? { type: "play" as const, cards: practiceBotMove(seatView(row.state, row.state.actor), reference.cards) } : reference;
        await saveMove(client, row, advanceGame(game, action).game);
        return true;
      }
      await lockCreditOwner(client, row.owner_id);
      if (!row.bedrock && !this.gatewayKey) await pause(client, row.id, "provider");
      else if (!row.state.format?.endsWith("full") && row.spent_micros + TURN_RESERVE > TABLE_LIMIT_MICROS) await pause(client, row.id, "limit");
      else if (await this.availableCredits(client, row.owner_id) < TURN_RESERVE) await pause(client, row.id, "balance");
      else {
        const claim = randomUUID();
        await client.query(`UPDATE arena.practice_games SET claim_id = $2,
          claim_until = CASE WHEN NOT bedrock AND NOT (state ? 'match') THEN clock_timestamp() + interval '45 seconds' END,
          bedrock_claim_until = CASE WHEN bedrock OR state ? 'match' THEN clock_timestamp() + interval '45 seconds' END, reserved_micros = $3, bot_ready = false WHERE id = $1`, [row.id, claim, TURN_RESERVE]);
        return { row, claim, options };
      }
      return true;
    });
    if (!work || work === true) return Boolean(work);

    const { row, claim, options } = work;
    const actor = activeTurn(roomGame(row)).actor;
    const { hand, ...visible } = gameSeatView(roomGame(row), actor);
    const { tricks, ...position } = "tricks" in visible ? visible : { ...visible, tricks: [] };
    let response: Awaited<ReturnType<BedrockChoice>> | undefined;
    try {
      const observation = {
        position, hand: hand.map(card => card.face), recentTricks: tricks.slice(-4),
        options: options.map(option => "cards" in option ? { type: option.type, cards: option.cards.map(cardFace) } : option),
      };
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
      const memory = { previous: row.state.modelConversations?.[actor], tricks };
      if (row.bedrock) {
        response = await this.bedrock!(row.model!, observation, timeout, memory);
      } else {
        const model = timedGatewayModel(row.model!);
        const turn = usesModelConversation(model) ? memory : undefined;
        response = await this.choose(model, this.gatewayKey!, row.state.format?.startsWith("friends") ? FRIENDS_BENCHMARK_RULES : BENCHMARK_RULES, observation,
          timeout, undefined, turn ? row.id + ":" + actor : row.id, COMPACT_TIMED_INFERENCE, turn);
      }
    } catch {
      // Keep the table paused for an explicit retry if the provider did not return a usable move.
    }
    const selected = response && options[response.index];
    const providerMicros = response?.metered ? Math.round(response.cost * 1_000_000) : NaN;
    const charge = Math.ceil(providerMicros * 5 / 4);
    await transaction(this.pool, async client => {
      const { rows: [locked] } = await client.query<PracticeRow>(selectTable + " WHERE g.id = $1 FOR UPDATE OF g", [row.id]);
      if (locked?.claim_id !== claim) return;
      await lockCreditOwner(client, locked.owner_id);
      if (locked.canceled || !selected || !Number.isSafeInteger(charge) || charge < 0 || charge > TURN_RESERVE) {
        await pause(client, locked.id, "provider");
        return;
      }
      await client.query(`INSERT INTO arena.practice_usage (claim_id, game_id, turn_version, provider_micros, charged_micros)
        VALUES ($1, $2, $3, $4, $5)`, [claim, locked.id, locked.version, providerMicros, charge]);
      await saveMove(client, locked, advanceGame(roomGame(locked), selected).game, charge, response?.conversation);
    });
    return true;
  }
}
