import { createHash } from "node:crypto";
import { applyFriendsAction, chooseFriendsAction, friendsSeatView, isFriendsView, newFriendsMatch, FRIENDS_SEATS } from "./finding-friends.js";
import type { FriendsAction, FriendsMatch } from "./finding-friends.js";
import { applyMatchAction, chooseMatchAction, matchSeatView, newFullMatch, newQuickDraw } from "./full-match.js";
import type { FullMatch } from "./full-match.js";
import type { DrawTiming } from "./draw.js";
import { cardFace, randomSource, SEATS, shuffled } from "./game.js";
import { TIMED_INFERENCE, VARIANT_BENCHMARK_MODELS, VARIANT_BENCHMARK_VERSION } from "./gateway-model.js";
import { modelOptions } from "./model-agent.js";
import { rankEntries, schedule, validCampaign } from "./model-benchmark.js";
import type { BenchmarkOutcome, ModelBoard } from "./model-benchmark.js";
import { ratingChanges, START_RATING } from "./rating.js";
import { activeTurn, isDrawTurn, isFriendsState, turnMs } from "./room-state.js";
import type { RoomMode } from "./room-state.js";

export const PILOT_PROTOCOLS = {
  quick: "tractor-model-quick-competition-v1",
  full: "tractor-model-full-v1",
  friends: "tractor-model-friends-v1",
  "friends-full": "tractor-model-friends-full-v1",
} as const satisfies Record<RoomMode, string>;
export type PilotMode = keyof typeof PILOT_PROTOCOLS;
export const FRIENDS_CLAUDE_PROTOCOL = "tractor-model-friends-v2";
export const FRIENDS_CROSSOVER_PROTOCOL = "tractor-model-friends-v3";
export const FRIENDS_BALANCED_PROTOCOL = "tractor-model-friends-v4";
export const FRIENDS_FRONTIER_PROTOCOL = "tractor-model-friends-v5";
export const FRIENDS_PROTOCOLS = [PILOT_PROTOCOLS.friends, FRIENDS_CLAUDE_PROTOCOL,
  FRIENDS_CROSSOVER_PROTOCOL, FRIENDS_BALANCED_PROTOCOL, FRIENDS_FRONTIER_PROTOCOL];
type Match = FullMatch | FriendsMatch;
type Sample = { cost: number; ms: number; turns: number };
type PilotPlay = { picks: number[]; measurements: Sample[]; turnDurationsMs?: number[] };
export type PilotRecord = { protocol: string; seed: string; matches: PilotPlay[]; competition?: true;
  inference?: typeof TIMED_INFERENCE; compactGeminiDraw?: true; appendModelTurns?: true };
const roster = ["openai/gpt-6-luna", "openai/gpt-6.2-sol", "google/gemini-4-carbon",
  "google/gemini-4-hydrogen", "openai/gpt-6.2-astra"];
const claudeRoster = ["anthropic/claude-opus-5.5", "anthropic/claude-fable-5.2",
  "openai/gpt-6.2-astra", "openai/gpt-6.2-sol", "google/gemini-4-carbon"];
const crossoverModels = ["anthropic/claude-fable-5.2", "openai/gpt-6-luna"];
const comparisonModels = ["anthropic/claude-fable-5.2", "anthropic/claude-opus-5.5", "google/gemini-4-hydrogen"];
export const MAX_PILOT_ACTIONS = 25_000;
const MAX_RANKED_FALLBACK_RATE = 0.05;

export function pilotMode(protocol: string): PilotMode | undefined {
  if (FRIENDS_PROTOCOLS.includes(protocol)) return "friends";
  return (Object.keys(PILOT_PROTOCOLS) as PilotMode[]).find(mode => PILOT_PROTOCOLS[mode] === protocol);
}

export function pilotSchedule(mode: PilotMode, seed: string, count: number, protocol: string = PILOT_PROTOCOLS[mode]) {
  if (mode === "quick") {
    if (protocol !== PILOT_PROTOCOLS.quick || !/^[a-f0-9]{64}$/.test(seed) ||
        (count !== 12 && !validCampaign(VARIANT_BENCHMARK_VERSION, count))) {
      throw new Error("Four-player competition rounds use 12, 72, or 144 rounds.");
    }
    if (count === 12) {
      const rounds = schedule(seed, 18, VARIANT_BENCHMARK_VERSION);
      const blocks = rounds.filter((_, index) => index % SEATS.length === 0);
      // Select the first three complete rotations that cover every model.
      for (const [first, a] of blocks.entries()) {
        for (let second = first + 1; second < blocks.length; second++) {
          const covered = [...a.models, ...blocks[second].models];
          const third = blocks.findIndex(({ models }, index) => index > second &&
            new Set([...covered, ...models]).size === VARIANT_BENCHMARK_MODELS.length);
          if (third !== -1) return [first, second, third].flatMap(index =>
            rounds.slice(index * SEATS.length, (index + 1) * SEATS.length));
        }
      }
      throw new Error("Could not cover the model roster in three blocks.");
    }
    return schedule(seed, count / SEATS.length, VARIANT_BENCHMARK_VERSION);
  }
  const seats = mode === "full" ? SEATS : FRIENDS_SEATS;
  if (pilotMode(protocol) !== mode || !/^[a-f0-9]{64}$/.test(seed) || !Number.isSafeInteger(count) ||
      count < seats.length || count > 30 || count % (mode === "full" ? 12 : seats.length) !== 0 ||
      ([FRIENDS_BALANCED_PROTOCOL, FRIENDS_FRONTIER_PROTOCOL].includes(protocol) && count !== 15)) {
    throw new Error("Complete pilot blocks must rotate through every seat.");
  }
  const [a, b, c, d] = shuffled(roster.slice(0, 4), randomSource(seed + ":partnerships"));
  const partnerships = [[a, b, c, d], [a, c, b, d], [a, b, d, c]];
  const friendsRoster = mode === "friends-full" ? [...roster.slice(0, 4), "openai/gpt-6-luna@high"]
    : protocol === FRIENDS_CLAUDE_PROTOCOL ? claudeRoster : roster;
  const anchors = protocol === FRIENDS_FRONTIER_PROTOCOL ? comparisonModels.slice(0, 2) : crossoverModels;
  const pool = protocol === FRIENDS_FRONTIER_PROTOCOL ? VARIANT_BENCHMARK_MODELS.map(model => model.id)
    : protocol === FRIENDS_CROSSOVER_PROTOCOL ? [...new Set([...roster, ...claudeRoster])] : [];
  const peers = shuffled(pool.filter(id => !anchors.includes(id)), randomSource(seed + ":lineups"));
  const [extraA, extraB] = shuffled(["openai/gpt-6.2-sol", "google/gemini-4-carbon"], randomSource(seed + ":extras"));
  const astra = "openai/gpt-6.2-astra";
  const luna = "openai/gpt-6-luna";
  const balancedLineups = shuffled([[astra, luna], [astra, extraA], [luna, extraB]], randomSource(seed + ":comparison"));
  return Array.from({ length: count / seats.length }, (_, block) => {
    const deck = createHash("sha256").update(seed + ":pilot:" + block).digest("hex");
    const lineup = protocol === FRIENDS_BALANCED_PROTOCOL ? [...comparisonModels, ...balancedLineups[block]]
      : peers.length ? [...anchors, ...Array.from({ length: 3 }, (_, offset) =>
      peers[(block * 3 + offset) % peers.length])] : friendsRoster;
    const models = mode === "full" ? partnerships[block % partnerships.length]
      : shuffled(lineup, randomSource(deck + ":seats"));
    return seats.map(rotation => ({ seed: deck, models: seats.map(seat => models[(seat + rotation) % seats.length]) }));
  }).flat();
}

export function startPilot(mode: PilotMode, seed: string, competition = false): Match {
  if (mode === "quick") return newQuickDraw(seed, true);
  return mode === "full" ? newFullMatch(seed, competition, competition)
    : newFriendsMatch(mode === "friends-full", seed, competition, competition);
}

function actionDescription(action: FriendsAction) {
  return "cards" in action ? { ...action, cards: action.cards.map(cardFace).sort() } : action;
}

export function pilotTurn(match: Match, turn: number) {
  const view = isFriendsState(match) ? friendsSeatView(match, match.active.actor)
    : matchSeatView(match, match.active.actor);
  const reference = isFriendsView(view) ? chooseFriendsAction(view) : chooseMatchAction(view);
  const options = shuffled(modelOptions(view, reference), randomSource(match.seed + ":options:" + turn));
  const { hand, completedDeals: _, matchResult: _2, ...state } = view;
  const { tricks, ...position } = "tricks" in state ? state : { ...state, tricks: [] };
  return { options, reference, observation: { ...position, hand: hand.map(card => card.face),
    recentTricks: tricks.slice(-4), options: options.map(actionDescription) } };
}

export function playPilot(match: Match, action: FriendsAction, timing?: DrawTiming): Match {
  if (isFriendsState(match)) return applyFriendsAction(match, match.active.actor, action, timing).match;
  if (action.type === "call-friend") throw new Error("Four-player matches have fixed partners.");
  return applyMatchAction(match, match.active.actor, action, timing).match;
}

export function replayPilotAction(match: Match, action: FriendsAction, elapsedMs?: number, fallback = false): Match {
  if (elapsedMs !== undefined && (!Number.isSafeInteger(elapsedMs) || elapsedMs < 0 || elapsedMs > turnMs(match))) {
    throw new Error("Invalid pilot turn duration.");
  }
  if (elapsedMs !== undefined && isDrawTurn(activeTurn(match))) {
    const timedOut = fallback && elapsedMs === turnMs(match);
    return playPilot(match, timedOut ? { type: "pass" } : action, { elapsedMs, timedOut });
  }
  return playPilot(match, action);
}

export function scorePilot(record: PilotRecord, previous?: ModelBoard,
  onOutcome?: (outcome: BenchmarkOutcome) => void, publishing = false): ModelBoard {
  const mode = pilotMode(record.protocol);
  if (!mode || !Array.isArray(record.matches)) throw new Error("Expected an archived format pilot.");
  if (mode === "quick" && !record.competition) throw new Error("This protocol requires competition play.");
  const schedule = pilotSchedule(mode, record.seed, record.matches.length, record.protocol);
  const modelIds = schedule[0].models;
  const ratings = new Map((previous?.entries ?? []).map(entry => [entry.modelId, Math.round(entry.rating * 100)]));
  const wins = new Map((previous?.entries ?? []).map(entry => [entry.modelId, entry.wins]));
  const played = new Map((previous?.entries ?? []).map(entry => [entry.modelId, entry.matches]));
  const history = previous ? [...previous.history] : [{ round: 0,
    ratings: Object.fromEntries(modelIds.map(id => [id, START_RATING / 100])) }];
  const performance = Object.fromEntries(Object.entries(previous?.performance ?? {}).map(([id, samples]) => [id, [...samples]]));
  const pilot = { decisions: 0, fallbackTurns: 0, ...previous?.pilot };
  const timing = new Map<string, { decisions: number; fallbacks: number }>();
  const prior = previous?.rounds ?? 0;
  for (const [index, { picks, measurements, turnDurationsMs }] of record.matches.entries()) {
    const { seed, models } = schedule[index];
    if (!Array.isArray(picks) || picks.length > MAX_PILOT_ACTIONS || measurements.length !== models.length) {
      throw new Error("Unexpected pilot match.");
    }
    if (record.competition && (!Array.isArray(turnDurationsMs) || turnDurationsMs.length !== picks.length)) {
      throw new Error("Competition pilots require a duration for every turn.");
    }
    let match = startPilot(mode, seed, record.competition);
    const turns = models.map(() => 0);
    for (const [turn, pick] of picks.entries()) {
      if (match.result) throw new Error("Unexpected action after the pilot match finished.");
      const { options, reference } = pilotTurn(match, turn);
      const action = pick === -1 && options.length > 1 ? reference : options[pick];
      if (!Number.isSafeInteger(pick) || !action) throw new Error("The pilot action is outside the legal shortlist.");
      if (options.length > 1) pilot.decisions++;
      if (pick === -1) pilot.fallbackTurns++;
      else if (options.length > 1) turns[match.active.actor]++;
      if (publishing && record.inference === TIMED_INFERENCE && options.length > 1) {
        const id = models[match.active.actor];
        const counts = timing.get(id) ?? { decisions: 0, fallbacks: 0 };
        counts.decisions++;
        if (pick === -1) counts.fallbacks++;
        timing.set(id, counts);
      }
      match = replayPilotAction(match, action, turnDurationsMs?.[turn], pick === -1);
    }
    if (!match.result) throw new Error("The pilot match is incomplete.");
    if ("winningTeam" in match.result) onOutcome?.({ models, winningParity: match.result.winningTeam });
    const players = match.result.placements.map(({ seat, place }) => ({ id: models[seat], place, forfeited: false }));
    for (const { id, place, after } of ratingChanges(players, ratings)) {
      ratings.set(id, after);
      wins.set(id, (wins.get(id) ?? 0) + Number(place === 1));
      played.set(id, (played.get(id) ?? 0) + 1);
    }
    for (const [seat, sample] of measurements.entries()) {
      if (!Number.isFinite(sample.cost) || sample.cost < 0 || !Number.isFinite(sample.ms) ||
          sample.ms < 0 || sample.turns !== turns[seat]) throw new Error("Invalid pilot measurements.");
      if (sample.turns) (performance[models[seat]] ??= []).push(sample);
    }
    history.push({ round: prior + index + 1, ratings: Object.fromEntries([...ratings].map(([id, value]) => [id, value / 100])) });
  }
  const tooSlow = [...timing].filter(([, { decisions, fallbacks }]) => fallbacks / decisions > MAX_RANKED_FALLBACK_RATE);
  if (tooSlow.length) {
    const failed = tooSlow.map(([id, { decisions, fallbacks }]) => id + " (" + fallbacks + "/" + decisions + ")");
    throw new Error("Timed records may only enter the standings when every model's fallback rate is at most 5%. " + failed.join(", "));
  }
  const entries = rankEntries(VARIANT_BENCHMARK_MODELS.filter(model => ratings.has(model.id)).map(({ id, name, lab }) => ({
    modelId: id, name, lab, rating: ratings.get(id)! / 100, matches: played.get(id)!, wins: wins.get(id)!,
  })));
  return { mode, rounds: prior + schedule.length, entries, history, performance, pilot };
}
