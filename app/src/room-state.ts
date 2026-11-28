import { createHash } from "node:crypto";
import { applyMatchAction, chooseMatchAction, matchSeatView } from "./full-match.js";
import type { FullMatch, MatchAction } from "./full-match.js";
import { houseMove, InvalidMove, playCards } from "./game.js";
import type { Game, Seat } from "./game.js";

export const TURN_MS = 60_000;
const CHIP_MS = 30_000;

export class ArenaError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Status = "waiting" | "playing" | "finished";
type RoomState = Game | FullMatch;
export type Room = {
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

export type Member = {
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

export type RoomSnapshot = Room & { seats: Member[] };
export type Action = { submissionId: string; turnVersion: number } & (MatchAction | { type: "extend" });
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
export const isFull = (room: Room) => room.status.startsWith("full-");
export const roomStatus = (room: Room) => room.status.replace(/^full-/, "") as Status | "closed";
export const isFullState = (game: RoomState): game is FullMatch => "active" in game;
export const activeTurn = (game: RoomState) => isFullState(game) ? game.active : game;

export function requireRoom<T extends Room>(room: T | undefined): asserts room is T {
  if (!room || room.status === "closed") throw new ArenaError(404, "Room unavailable.");
}

export function requireMember(seats: Member[], token: string): Member {
  const hash = hashToken(token);
  const member = seats.find((seat) => seat.token_hash === hash);
  if (!member) throw new ArenaError(404, "Room unavailable.");
  return member;
}

function play(room: RoomSnapshot, now: Date, action: MatchAction, kind: "played" | "timeout"): TurnUpdate {
  const current = room.game!;
  const actor = activeTurn(current).actor;
  let game: RoomState;
  let played: number[] | undefined;
  if (isFullState(current)) {
    const result = applyMatchAction(current, actor, action);
    game = result.match;
    played = result.played;
  } else {
    if (action.type !== "play") throw new InvalidMove("Submit the cards to play.");
    ({ game, played } = playCards(current, actor, action.cards));
  }
  const phase = game.result ? "finished" : "playing";
  const status = isFullState(game) ? `full-${phase}` as const : phase;
  const next = activeTurn(game).actor;
  const deadline = game.result ? null : after(now, room.seats.some((seat) => seat.game_seat === next && seat.forfeited) ? 0 : TURN_MS);
  return {
    room: { ...room, game, version: room.version + 1, turn_deadline: deadline, extended: false, status },
    kind,
    payload: {
      actor, requested: "cards" in action ? action.cards : [], played, state: game, deadline,
      ...(isFullState(game) ? { action: action.type } : {}),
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
  const action: MatchAction = isFullState(room.game)
    ? chooseMatchAction(matchSeatView(room.game, actor)) : { type: "play", cards: houseMove(room.game) };
  const next = changedSeat ? { ...room, seats: room.seats.map((member) => member.slot === seat.slot ? changedSeat : member) } : room;
  return { ...play(next, now, action, "timeout"), changedSeat };
}

export function turnReceipt(update: TurnUpdate): Receipt {
  const { played } = update.payload;
  return Array.isArray(played) ? { version: update.room.version, played } : { version: update.room.version };
}
