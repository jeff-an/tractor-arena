import { friendsPublicView } from "./finding-friends.js";
import { matchPublicView } from "./full-match.js";
import { cardPoints, publicView, trickWinner } from "./game.js";
import { activeTurn, isFriendsState, isFullState } from "./room-state.js";
import type { DrawTiming } from "./draw.js";
import type { EventKind, Room } from "./room-state.js";
import type { FailedThrow, Play, TableSeat } from "./game.js";

type Game = NonNullable<Room["game"]>;
export type MatchEvent = {
  version: number;
  recorded_at: Date;
  kind: EventKind;
  payload: {
    state?: Game;
    completedGame?: Game;
    action?: "declare" | "pass" | "play" | "call-friend" | "rule";
    requested?: number[];
    played?: number[];
    friend?: { face: string; occurrence: 1 | 2 };
    deadline?: string | null;
    drawTiming?: DrawTiming;
    failedThrow?: FailedThrow;
    option?: number;
  };
};

export function spectatorGame(game: Game) {
  return isFriendsState(game) ? friendsPublicView(game) : isFullState(game) ? matchPublicView(game) : publicView(game);
}

function position(game: Game) {
  const visible = spectatorGame(game);
  return {
    deal: "deal" in visible ? visible.deal : 1,
    phase: visible.phase,
    actor: visible.actor,
    levels: visible.levels,
    ...("trump" in visible ? { trump: visible.trump, dealer: visible.dealer, attackingPoints: visible.attackingPoints }
      : { level: visible.level, bid: visible.bid }),
    ...("friend" in visible ? { friend: visible.friend, defendingSeats: visible.defendingSeats } : {}),
    ...("draw" in visible && visible.draw ? { drawn: visible.draw.drawn, handSizes: visible.handSizes } : {}),
    ...("revealedKitty" in visible && visible.revealedKitty ? { revealedKitty: visible.revealedKitty } : {}),
    ...("competition" in visible && visible.competition ? { competition: visible.competition } : {}),
  };
}

function completedDeal(before: Game, after: Game) {
  if ("deals" in after) {
    if ("deals" in before && after.deals.length > before.deals.length) return after.deals.at(-1);
  } else if (after.result && !before.result) {
    return { deal: 1, dealer: after.dealer, trump: after.trump, result: after.result };
  }
}

export function replayEvents(previous: Game | null, rows: MatchEvent[]) {
  return rows.map(({ version, recorded_at, kind, payload }) => {
    const before = previous;
    const after = payload.state ?? before;
    previous = after;
    if (!after || (!before && kind !== "started")) throw new Error("Replay is missing a game snapshot.");
    const completedGame = payload.completedGame?.result ?? (after.gameOutcomes ? after.result : null);
    const base = { version, recordedAt: recorded_at, kind, position: position(after),
      ...(completedGame ? { completedGame } : {}),
      ...(payload.completedGame && after.gameOutcomes ? { nextGame: after.gameOutcomes.length + 1 } : {}) };
    if (kind === "started") return base;

    const turn = activeTurn(before!);
    const actor = turn.actor;
    if (kind === "extended") return { ...base, actor };
    if (turn.phase === "bury") return { ...base, actor, action: "bury" };
    if (turn.phase === "declare") {
      const declaration = { ...base, actor, ...(payload.drawTiming ? { drawTiming: payload.drawTiming } : {}) };
      return payload.action === "declare" ? { ...declaration, action: "declare", cards: payload.requested }
        : { ...declaration, action: "pass" };
    }
    if (turn.phase === "friend") {
      const friend = payload.friend;
      return { ...base, actor, action: "call-friend", friend: friend && { face: friend.face, occurrence: friend.occurrence } };
    }
    if (payload.action === "rule" && turn.phase === "play" && turn.competition?.ruling) {
      return { ...base, actor, action: "rule", option: payload.option, leadSeat: turn.competition.ruling.leader,
        ...(payload.played?.length ? { cards: payload.played } : {}) };
    }
    if (payload.failedThrow && !payload.played?.length) return { ...base, actor, action: "play", failedThrow: payload.failedThrow };
    if (turn.phase !== "play" || !payload.played?.length) throw new Error("Replay is missing a played card.");

    // Only the cards that actually reached the trick are public, including when a throw was reduced.
    const cards = payload.played;
    const plays: Play<TableSeat>[] = [...turn.trick, { seat: actor, cards }];
    const finished = payload.completedGame ?? after;
    const result = completedDeal(before!, finished);
    const nextTurn = activeTurn(finished);
    const recorded = (!result || finished.result) && "tricks" in nextTurn ? nextTurn.tricks.at(-1) : undefined;
    const trick = plays.length !== turn.hands.length ? undefined : recorded ? { winner: recorded.winner, points: recorded.points }
      : { winner: trickWinner(plays, turn.trump), points: plays.flatMap((play) => play.cards).reduce((sum, card) => sum + cardPoints(card), 0) };
    return { ...base, actor, action: "play", cards, trick, completedDeal: result,
      ...(payload.failedThrow ? { failedThrow: payload.failedThrow } : {}) };
  });
}
