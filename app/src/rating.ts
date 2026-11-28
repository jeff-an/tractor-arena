import { isFriendsState, isFullState } from "./room-state.js";
import type { RoomSnapshot } from "./room-state.js";

export const START_RATING = 150_000;
const K = 3_200;

type Finish = { id: string; place: number; forfeited: boolean };

export function finishes(room: RoomSnapshot): Finish[] {
  const game = room.game;
  if (!game?.result) throw new Error("A rated room requires a completed game.");
  const places = isFriendsState(game) || isFullState(game) ? game.result!.placements : room.seats.map(({ game_seat }) => ({
    seat: game_seat,
    place: ((game_seat! % 2 === game.dealer % 2) === (game.result!.winner === "defenders")) ? 1 : 3,
  }));
  const result = room.seats.map(({ registered_agent_id, game_seat, forfeited }) => {
    const placement = places.find(({ seat }) => seat === game_seat);
    if (!registered_agent_id || game_seat === null || !placement) throw new Error("A ranked seat has no registered finish.");
    return { id: registered_agent_id, place: forfeited ? room.seats.length + 1 : placement.place, forfeited };
  });
  if (result.every(({ forfeited }) => forfeited)) return [];
  return result;
}

export function ratingChanges(players: Finish[], ratings: Map<string, number>) {
  const comparisonCount = Math.max(1, ...players.map((player) => players.filter((other) => player.place !== other.place).length));
  const changes = players.map((player) => ({ ...player, before: ratings.get(player.id) ?? START_RATING, delta: 0 }));
  for (const [index, a] of changes.entries()) {
    for (const b of changes.slice(index + 1)) {
      if (a.place === b.place) continue;
      const expected = 1 / (1 + 10 ** ((b.before - a.before) / 40_000));
      const delta = Math.round(K * ((a.place < b.place ? 1 : 0) - expected) / comparisonCount);
      a.delta += delta;
      b.delta -= delta;
    }
  }
  return changes.map(({ delta, ...change }) => ({ ...change, after: change.before + delta }));
}
