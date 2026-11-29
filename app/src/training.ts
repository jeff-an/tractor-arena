import type { FriendsAction } from "./finding-friends.js";
import type { MatchEvent } from "./replay.js";
import { activeTurn, battleView, canExtendTurn, drawClock, gameSeatView, initialChips, isDrawTurn, isRanked, modeOf } from "./room-state.js";
import type { RoomSnapshot } from "./room-state.js";

type Phase = ReturnType<typeof activeTurn>["phase"];

function recordedAction(event: MatchEvent, phase: Phase): FriendsAction | { type: "extend" } {
  const { action, requested, friend } = event.payload;
  if (event.kind === "extended") return { type: "extend" };
  if (phase === "declare") {
    if (action === "pass") return { type: "pass" };
    if (action === "declare" && requested?.length) return { type: "declare", cards: requested };
  }
  if (phase === "friend" && friend) return { type: "call-friend", face: friend.face, occurrence: friend.occurrence };
  if (phase === "play" && action === "rule" && event.payload.option !== undefined) return { type: "rule", option: event.payload.option };
  if ((phase === "play" || phase === "bury") && requested?.length) return { type: "play", cards: requested };
  throw new Error("The match archive is missing a decision.");
}

export async function* decisionRecords(room: RoomSnapshot, events: AsyncIterable<MatchEvent>) {
  if (!room.game?.result) throw new Error("The match archive is missing its final result.");
  const seats = room.seats.map((member) => {
    if (member.game_seat === null) throw new Error("The match archive is missing a seat assignment.");
    return { seat: member.game_seat, agentId: member.agent_id, agentVersion: member.agent_version,
      ...(member.registered_agent_id ? { registrationId: member.registered_agent_id } : {}) };
  }).sort((a, b) => a.seat - b.seat);
  const chips = new Map(seats.map(({ seat }) => [seat, initialChips(modeOf(room))]));
  const forfeited = new Set<number>();
  let lastVersion: number | undefined;
  let game: NonNullable<RoomSnapshot["game"]> | undefined;
  let deadline: string | null = null;
  let extended = false;

  for await (const event of events) {
    if (lastVersion === undefined) {
      game = event.payload.state;
      if (event.kind !== "started" || !game || game.ruleset !== room.game.ruleset) {
        throw new Error("The match archive is missing its start state.");
      }
      yield { kind: "match", schemaVersion: 1, roomId: room.id, ruleset: game.ruleset, ranked: isRanked(room),
        firstVersion: event.version, finalVersion: room.version, seats,
        ...(room.battle_games ? { games: room.battle_games } : {}) } as const;
    } else {
      if (event.version !== lastVersion + 1 || event.kind === "started" || !game || game.result) {
        throw new Error("The match archive is out of order.");
      }
      const turn = activeTurn(game);
      const { actor, phase } = turn;
      const draw = isDrawTurn(turn);
      const ruling = phase === "play" && turn.competition?.ruling;
      const available = chips.get(actor);
      if (available === undefined) throw new Error("The match archive refers to an unknown seat.");
      const action = recordedAction(event, phase);
      const wasForfeited = forfeited.has(actor);
      yield { kind: "decision", version: event.version, recordedAt: event.recorded_at,
        seat: actor, ...(room.battle_games ? { gameNumber: (game.gameOutcomes?.length ?? 0) + 1 } : {}), source: event.kind === "timeout" ? "house" : "agent",
        observation: { version: lastVersion, game: { ...gameSeatView(game, actor), ...drawClock(game, deadline ? new Date(deadline) : null) },
          chips: available, forfeited: wasForfeited,
          turn: !wasForfeited && deadline ? { version: lastVersion, deadline, type: phase,
            canExtend: canExtendTurn(turn) && !extended && available > 0 } : null },
        action, ...(event.payload.drawTiming ? { drawTiming: event.payload.drawTiming } : {}),
        ...(event.payload.failedThrow ? { failedThrow: event.payload.failedThrow } : {}),
        ...(event.payload.played ? { played: event.payload.played } : {}) } as const;
      if (event.kind === "extended") {
        chips.set(actor, available - 1);
      } else {
        game = event.payload.state;
        if (!game) throw new Error("The match archive is missing a game snapshot.");
      }
      if (event.payload.completedGame) {
        yield { kind: "game-result", version: event.version, gameNumber: game?.gameOutcomes?.length,
          result: event.payload.completedGame.result } as const;
        for (const { seat } of seats) chips.set(seat, initialChips(modeOf(room)));
      }
      if (event.kind === "timeout" && ((!draw && !ruling) || event.payload.drawTiming?.forfeited)) forfeited.add(actor);
    }
    extended = event.kind === "extended";
    lastVersion = event.version;
    deadline = event.payload.deadline ?? null;
  }

  if (lastVersion !== room.version || !game?.result) throw new Error("The match archive ended before its final result.");
  yield { kind: "result", version: lastVersion, result: room.game.result, ...battleView(room),
    forfeitedSeats: seats.filter(({ seat }) => forfeited.has(seat)).map(({ seat }) => seat) } as const;
}
