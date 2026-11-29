import { createHash } from "node:crypto";
import { DRAW_MS } from "./draw.js";
import type { DrawTiming } from "./draw.js";
import { applyFriendsAction, chooseFriendsAction, friendsRuleset, FRIENDS_SEATS, friendsSeatView, newFriendsMatch } from "./finding-friends.js";
import type { FriendsAction, FriendsMatch } from "./finding-friends.js";
import { applyMatchAction, chooseMatchAction, FULL_DRAW_RULESET, matchSeatView, newFullMatch, newQuickDraw, QUICK_DRAW_RULESET } from "./full-match.js";
import type { FullMatch } from "./full-match.js";
import { deal, defaultRuling, FULL_RULESET, houseMove, InvalidMove, playCards, seatView, SEATS } from "./game.js";
import type { FailedThrow, Game, TableSeat } from "./game.js";

export const TURN_MS = 60_000;
export const READY_MS = 60_000;
export const IP_SEAT_LIMIT = 5;
export const MAX_BATTLE_GAMES = 5;
const CHIP_MS = 30_000;
const LEAD_MS = 20_000;
const FOLLOW_MS = 10_000;

export class ArenaError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Status = "waiting" | "playing" | "finished";
const roomPrefixes = { quick: "", full: "full-", friends: "friends-", "friends-full": "friends-full-" } as const;
export type RoomMode = keyof typeof roomPrefixes;
export const ROOM_MODES = Object.keys(roomPrefixes) as RoomMode[];
type VariantStatus = `${"ranked-" | "battle-" | ""}${typeof roomPrefixes[RoomMode]}${Status}`;
type GameState = Game | FullMatch | FriendsMatch;
type GameOutcome = { winners: TableSeat[]; result: NonNullable<GameState["result"]> };
export type RoomState = GameState & { gameOutcomes?: GameOutcome[] };
export type Room = {
  id: string;
  battle_games?: number | null;
  lobby_owner_id?: string | null;
  invite_expires_at: Date;
  status: VariantStatus | "closed";
  version: number;
  ready_id: string | null;
  ready_deadline: Date | null;
  turn_deadline: Date | null;
  game: RoomState | null;
  extended: boolean;
};

export type Member = {
  slot: TableSeat;
  agent_id: string;
  agent_version: string | null;
  registered_agent_id?: string | null;
  token_hash: string;
  join_id_hash: string;
  ready_id: string | null;
  game_seat: TableSeat | null;
  draw_ready_id?: string | null;
  competition_ready_id?: string | null;
  chips: number;
  forfeited: boolean;
};

export type RoomSnapshot = Room & { seats: Member[] };
export type Action = { submissionId: string; turnVersion: number } & (FriendsAction | { type: "extend" });
export type Receipt = { version: number; played?: number[] };
export type EventKind = "started" | "played" | "extended" | "timeout";

export type TurnUpdate = {
  room: RoomSnapshot;
  changedSeat?: Member;
  refillChips?: number;
  kind: Exclude<EventKind, "started">;
  payload: Record<string, unknown>;
};

export const hashToken = (value: string) => createHash("sha256").update(value).digest("hex");
export const after = (now: Date, ms: number) => new Date(now.getTime() + ms);
export const statusFor = (mode: RoomMode, status: Status, ranked = false, battle = false): VariantStatus =>
  `${ranked ? "ranked-" : battle ? "battle-" : ""}${roomPrefixes[mode]}${status}`;
const supportedStatuses = (status: Status) => ROOM_MODES.flatMap(mode =>
  [statusFor(mode, status), statusFor(mode, status, true), statusFor(mode, status, false, true)]);
export const WAITING_STATUSES = supportedStatuses("waiting");
export const PLAYING_STATUSES = supportedStatuses("playing");
export const isRanked = (room: Room) => room.status.startsWith("ranked-");
export const isBattle = (room: Room) => room.status.startsWith("battle-");
export const modeOf = (room: Pick<Room, "status">): RoomMode => {
  const status = room.status.replace(/^(ranked|battle)-/, "");
  if (status.startsWith("friends-full-")) return "friends-full";
  if (status.startsWith("friends-")) return "friends";
  return status.startsWith("full-") ? "full" : "quick";
};
export const tableSeats = (mode: RoomMode) => mode.startsWith("friends") ? FRIENDS_SEATS : SEATS;
export const initialChips = (mode: RoomMode) => mode.endsWith("full") ? 3 : 1;
export const roomStatus = (room: Room) => room.status.slice((isRanked(room) || isBattle(room) ? 7 : 0) + roomPrefixes[modeOf(room)].length) as Status | "closed";
export const isFriendsState = (game: RoomState): game is FriendsMatch => friendsRuleset(game.ruleset);
export const isFullState = (game: RoomState): game is FullMatch => "active" in game &&
  [FULL_RULESET, FULL_DRAW_RULESET, QUICK_DRAW_RULESET].includes(game.ruleset);
export const activeTurn = (game: RoomState) => "active" in game ? game.active : game;
export const isDrawTurn = (turn: ReturnType<typeof activeTurn>) => turn.phase === "declare" && Boolean(turn.draw);
export function turnMs(game: RoomState): number {
  const turn = activeTurn(game);
  if (isDrawTurn(turn)) return DRAW_MS;
  if (turn.phase === "play" && turn.competition) return turn.competition.ruling || turn.trick.length ? FOLLOW_MS : LEAD_MS;
  return TURN_MS;
}
export const canExtendTurn = (turn: ReturnType<typeof activeTurn>) =>
  !isDrawTurn(turn) && !(turn.phase === "play" && turn.competition);
export const drawClock = (game: RoomState, deadline: Date | null) => deadline && isDrawTurn(activeTurn(game))
  ? { drawClock: { startedAt: after(deadline, -DRAW_MS), deadline } } : {};

export function startGame(mode: RoomMode, progressive: boolean, competition: boolean): RoomState {
  if (mode === "quick") return progressive ? newQuickDraw(undefined, competition) : deal();
  if (mode === "full") return newFullMatch(undefined, progressive, competition);
  return newFriendsMatch(mode === "friends-full", undefined, progressive, competition);
}

function gameOutcome(game: RoomState): GameOutcome {
  if (!game.result) throw new Error("The game has no result.");
  if (isFriendsState(game)) return { winners: game.result.winningSeats, result: game.result };
  const winningTeam = "active" in game ? game.result.winningTeam
    : (game.dealer + Number(game.result.winner === "attackers")) % 2;
  const winners = SEATS.filter(seat => seat % 2 === winningTeam);
  const result = game.result;
  return { winners, result };
}

export function battleView(room: Room) {
  if (!isBattle(room) || !room.battle_games) return {};
  const completed = room.game?.gameOutcomes ?? [];
  const victories = tableSeats(modeOf(room)).map(seat => completed.filter(game => game.winners.includes(seat)).length);
  return { battle: { games: room.battle_games, currentGame: Math.min(completed.length + 1, room.battle_games), completed,
    victories, winningSeats: completed.length === room.battle_games
      ? tableSeats(modeOf(room)).filter(seat => victories[seat] === Math.max(...victories)) : [] } };
}

export function gameSeatView(game: RoomState, seat: TableSeat) {
  if (isFriendsState(game)) return friendsSeatView(game, seat);
  if (seat === 4) throw new Error("Unexpected fifth seat in a four-player room.");
  return isFullState(game) ? matchSeatView(game, seat) : seatView(game, seat);
}

export function requireRoom<T extends Room>(room: T | undefined): asserts room is T {
  if (!room || room.status === "closed") throw new ArenaError(404, "Room unavailable.");
}

export function requireMember(seats: Member[], token: string): Member {
  const hash = hashToken(token);
  const member = seats.find((seat) => seat.token_hash === hash);
  if (!member) throw new ArenaError(404, "Room unavailable.");
  return member;
}

export function advanceGame(current: RoomState, action: FriendsAction, timing?: DrawTiming) {
  let game: RoomState;
  let played: number[] | undefined;
  let failedThrow: FailedThrow | undefined;
  if (isFriendsState(current)) {
    const result = applyFriendsAction(current, current.active.actor, action, timing);
    game = result.match;
    played = result.played;
    failedThrow = result.failedThrow;
  } else if (isFullState(current)) {
    if (action.type === "call-friend") throw new InvalidMove("This room does not use a friend call.");
    const result = applyMatchAction(current, current.active.actor, action, timing);
    game = result.match;
    played = result.played;
    failedThrow = result.failedThrow;
  } else {
    if (action.type !== "play") throw new InvalidMove("Submit the cards to play.");
    ({ game, played } = playCards(current, current.actor, action.cards));
  }
  return { game, played, failedThrow };
}

export function houseAction(game: RoomState): FriendsAction {
  if (isFriendsState(game)) return chooseFriendsAction(friendsSeatView(game, game.active.actor));
  if (isFullState(game)) return chooseMatchAction(matchSeatView(game, game.active.actor));
  return { type: "play", cards: houseMove(game) };
}

function play(room: RoomSnapshot, now: Date, action: FriendsAction, kind: "played" | "timeout", drawForfeit = false): TurnUpdate {
  const current = room.game!;
  const turn = activeTurn(current);
  const actor = turn.actor;
  const draw = isDrawTurn(turn);
  const forfeit = room.seats.some(seat => seat.game_seat === actor && seat.forfeited);
  const timing = draw && room.turn_deadline ? { elapsedMs: forfeit ? 0 :
    Math.max(0, Math.min(DRAW_MS, DRAW_MS + now.getTime() - room.turn_deadline.getTime())), timedOut: kind === "timeout",
    ...(drawForfeit ? { forfeited: true } : {}) } : undefined;
  let { game, played, failedThrow } = advanceGame(current, action, timing);
  let completedGame: RoomState | undefined;
  let refillChips: number | undefined;
  if (room.battle_games) {
    const gameOutcomes = current.gameOutcomes ?? [];
    game = { ...game, gameOutcomes };
    if (game.result) {
      const completed = [...gameOutcomes, gameOutcome(game)];
      if (completed.length < room.battle_games) {
        completedGame = game;
        game = { ...startGame(modeOf(room), true, true), gameOutcomes: completed };
        refillChips = initialChips(modeOf(room));
      } else {
        game.gameOutcomes = completed;
      }
    }
  }
  const phase = game.result ? "finished" : "playing";
  const status = statusFor(modeOf(room), phase, isRanked(room), isBattle(room));
  const next = activeTurn(game).actor;
  const deadline = game.result ? null : after(now, room.seats.some((seat) => seat.game_seat === next && seat.forfeited) ? 0 : turnMs(game));
  return {
    room: { ...room, game, version: room.version + 1, turn_deadline: deadline, extended: false, status,
      seats: refillChips === undefined ? room.seats : room.seats.map(seat => ({ ...seat, chips: refillChips })) },
    refillChips,
    kind,
    payload: {
      actor, requested: "cards" in action ? action.cards : [], played, state: game, deadline,
      ...(completedGame ? { completedGame } : {}),
      ...("active" in game ? { action: action.type } : {}),
      ...(action.type === "rule" ? { option: action.option } : {}),
      ...(failedThrow ? { failedThrow } : {}),
      ...(timing ? { drawTiming: timing } : {}),
      ...(action.type === "call-friend" ? { friend: { face: action.face, occurrence: action.occurrence } } : {}),
    },
  };
}

export function planAction(room: RoomSnapshot, seat: Member, action: Action, now: Date): TurnUpdate {
  const active = room.game && activeTurn(room.game);
  if (!active || !room.turn_deadline || room.version !== action.turnVersion || room.turn_deadline <= now ||
      seat.game_seat !== active.actor || seat.forfeited) throw new ArenaError(409, "This turn is inactive.");
  if (action.type !== "extend") return play(room, now, action, "played");
  if (!canExtendTurn(active) || room.extended || seat.chips < 1) throw new ArenaError(409, "No time chip is available.");
  const changedSeat = { ...seat, chips: seat.chips - 1 };
  const deadline = after(room.turn_deadline, CHIP_MS);
  return {
    room: { ...room, version: room.version + 1, turn_deadline: deadline, extended: true,
      seats: room.seats.map((member) => member.slot === seat.slot ? changedSeat : member) },
    changedSeat,
    kind: "extended",
    payload: { actor: active.actor, deadline },
  };
}

export function planTimeout(room: RoomSnapshot, now: Date): TurnUpdate | undefined {
  if (!room.game || !room.turn_deadline || room.turn_deadline > now) return undefined;
  const actor = activeTurn(room.game).actor;
  const seat = room.seats.find((member) => member.game_seat === actor)!;
  const game = room.game;
  const turn = activeTurn(game);
  const ruling = turn.phase === "play" && turn.competition?.ruling;
  if (ruling) return play(room, now, defaultRuling(ruling), "timeout");
  if (turn.phase === "declare" && turn.draw && !seat.forfeited) {
    const previous = turn.draw.decisions.filter(decision => decision.seat === actor).slice(-3);
    const drawForfeit = previous.length === 3 && previous.every(decision => decision.timedOut);
    const passed = play(room, now, { type: "pass" }, "timeout", drawForfeit);
    if (!drawForfeit) return passed;
    const changedSeat = { ...seat, forfeited: true };
    return { ...passed, changedSeat, room: { ...passed.room,
      seats: passed.room.seats.map(member => member.slot === seat.slot ? changedSeat : member) } };
  }
  const changedSeat = seat.forfeited ? undefined : { ...seat, forfeited: true };
  const action = houseAction(game);
  const next = changedSeat ? { ...room, seats: room.seats.map((member) => member.slot === seat.slot ? changedSeat : member) } : room;
  return { ...play(next, now, action, "timeout"), changedSeat };
}

export function turnReceipt(update: TurnUpdate): Receipt {
  const { played } = update.payload;
  return Array.isArray(played) ? { version: update.room.version, played } : { version: update.room.version };
}
