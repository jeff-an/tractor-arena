import { createHash } from "node:crypto";
import { applyFriendsAction, chooseFriendsAction, FRIENDS_FULL, FRIENDS_QUICK, FRIENDS_SEATS, friendsSeatView } from "./finding-friends.js";
import type { FriendsAction, FriendsMatch } from "./finding-friends.js";
import { applyMatchAction, chooseMatchAction, matchSeatView } from "./full-match.js";
import type { FullMatch } from "./full-match.js";
import { FULL_RULESET, houseMove, InvalidMove, playCards, seatView, SEATS } from "./game.js";
import type { Game, TableSeat } from "./game.js";

export const TURN_MS = 60_000;
export const READY_MS = 60_000;
export const IP_SEAT_LIMIT = 5;
const CHIP_MS = 30_000;

export class ArenaError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Status = "waiting" | "playing" | "finished";
const roomPrefixes = { quick: "", full: "full-", friends: "friends-", "friends-full": "friends-full-" } as const;
export type RoomMode = keyof typeof roomPrefixes;
export const ROOM_MODES = Object.keys(roomPrefixes) as RoomMode[];
type VariantStatus = `${"ranked-" | ""}${typeof roomPrefixes[RoomMode]}${Status}`;
type RoomState = Game | FullMatch | FriendsMatch;
export type Room = {
  id: string;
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
  kind: Exclude<EventKind, "started">;
  payload: Record<string, unknown>;
};

export const hashToken = (value: string) => createHash("sha256").update(value).digest("hex");
export const after = (now: Date, ms: number) => new Date(now.getTime() + ms);
export const statusFor = (mode: RoomMode, status: Status, ranked = false): VariantStatus => `${ranked ? "ranked-" : ""}${roomPrefixes[mode]}${status}`;
export const WAITING_STATUSES = ROOM_MODES.flatMap((mode) => [statusFor(mode, "waiting"), statusFor(mode, "waiting", true)]);
export const PLAYING_STATUSES = ROOM_MODES.flatMap((mode) => [statusFor(mode, "playing"), statusFor(mode, "playing", true)]);
export const isRanked = (room: Room) => room.status.startsWith("ranked-");
export const modeOf = (room: Pick<Room, "status">): RoomMode => {
  const status = room.status.replace(/^ranked-/, "");
  if (status.startsWith("friends-full-")) return "friends-full";
  if (status.startsWith("friends-")) return "friends";
  return status.startsWith("full-") ? "full" : "quick";
};
export const tableSeats = (mode: RoomMode) => mode.startsWith("friends") ? FRIENDS_SEATS : SEATS;
export const initialChips = (mode: RoomMode) => mode.endsWith("full") ? 3 : 1;
export const roomStatus = (room: Room) => room.status.slice((isRanked(room) ? 7 : 0) + roomPrefixes[modeOf(room)].length) as Status | "closed";
export const isFriendsState = (game: RoomState): game is FriendsMatch => game.ruleset === FRIENDS_FULL || game.ruleset === FRIENDS_QUICK;
export const isFullState = (game: RoomState): game is FullMatch => "active" in game && game.ruleset === FULL_RULESET;
export const activeTurn = (game: RoomState) => "active" in game ? game.active : game;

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

function play(room: RoomSnapshot, now: Date, action: FriendsAction, kind: "played" | "timeout"): TurnUpdate {
  const current = room.game!;
  const actor = activeTurn(current).actor;
  let game: RoomState;
  let played: number[] | undefined;
  if (isFriendsState(current)) {
    const result = applyFriendsAction(current, current.active.actor, action);
    game = result.match;
    played = result.played;
  } else if (isFullState(current)) {
    if (action.type === "call-friend") throw new InvalidMove("This room does not use a friend call.");
    const result = applyMatchAction(current, current.active.actor, action);
    game = result.match;
    played = result.played;
  } else {
    if (action.type !== "play") throw new InvalidMove("Submit the cards to play.");
    ({ game, played } = playCards(current, current.actor, action.cards));
  }
  const phase = game.result ? "finished" : "playing";
  const status = statusFor(modeOf(room), phase, isRanked(room));
  const next = activeTurn(game).actor;
  const deadline = game.result ? null : after(now, room.seats.some((seat) => seat.game_seat === next && seat.forfeited) ? 0 : TURN_MS);
  return {
    room: { ...room, game, version: room.version + 1, turn_deadline: deadline, extended: false, status },
    kind,
    payload: {
      actor, requested: "cards" in action ? action.cards : [], played, state: game, deadline,
      ...("active" in game ? { action: action.type } : {}),
      ...(action.type === "call-friend" ? { friend: { face: action.face, occurrence: action.occurrence } } : {}),
    },
  };
}

export function planAction(room: RoomSnapshot, seat: Member, action: Action, now: Date): TurnUpdate {
  const active = room.game && activeTurn(room.game);
  if (!active || !room.turn_deadline || room.version !== action.turnVersion || room.turn_deadline <= now ||
      seat.game_seat !== active.actor || seat.forfeited) throw new ArenaError(409, "This turn is inactive.");
  if (action.type !== "extend") return play(room, now, action, "played");
  if (room.extended || seat.chips < 1) throw new ArenaError(409, "No time chip is available.");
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
  const changedSeat = seat.forfeited ? undefined : { ...seat, forfeited: true };
  const game = room.game;
  const action: FriendsAction = isFriendsState(game) ? chooseFriendsAction(friendsSeatView(game, game.active.actor))
    : isFullState(game) ? chooseMatchAction(matchSeatView(game, game.active.actor)) : { type: "play", cards: houseMove(game) };
  const next = changedSeat ? { ...room, seats: room.seats.map((member) => member.slot === seat.slot ? changedSeat : member) } : room;
  return { ...play(next, now, action, "timeout"), changedSeat };
}

export function turnReceipt(update: TurnUpdate): Receipt {
  const { played } = update.payload;
  return Array.isArray(played) ? { version: update.room.version, played } : { version: update.room.version };
}
