import { createHash } from "node:crypto";
import { applyFriendsAction, chooseFriendsAction, friendsSeatView, isFriendsView, newFriendsMatch, FRIENDS_SEATS } from "./finding-friends.js";
import type { FriendsAction, FriendsMatch } from "./finding-friends.js";
import { applyMatchAction, chooseMatchAction, matchSeatView, newFullMatch } from "./full-match.js";
import type { FullMatch } from "./full-match.js";
import { cardFace, randomSource, SEATS, shuffled } from "./game.js";
import { VARIANT_BENCHMARK_MODELS } from "./gateway-model.js";
import { modelOptions } from "./model-agent.js";
import { rankEntries } from "./model-benchmark.js";
import type { ModelBoard } from "./model-benchmark.js";
import { ratingChanges, START_RATING } from "./rating.js";
import { isFriendsState } from "./room-state.js";
import type { RoomMode } from "./room-state.js";

export const PILOT_PROTOCOLS = {
  full: "tractor-model-full-v1",
  friends: "tractor-model-friends-v1",
  "friends-full": "tractor-model-friends-full-v1",
} as const satisfies Record<Exclude<RoomMode, "quick">, string>;
export type PilotMode = keyof typeof PILOT_PROTOCOLS;
export const FRIENDS_CLAUDE_PROTOCOL = "tractor-model-friends-v2";
export const FRIENDS_CROSSOVER_PROTOCOL = "tractor-model-friends-v3";
export const FRIENDS_BALANCED_PROTOCOL = "tractor-model-friends-v4";
export const FRIENDS_PROTOCOLS = [PILOT_PROTOCOLS.friends, FRIENDS_CLAUDE_PROTOCOL,
  FRIENDS_CROSSOVER_PROTOCOL, FRIENDS_BALANCED_PROTOCOL];
type Match = FullMatch | FriendsMatch;
type Sample = { cost: number; ms: number; turns: number };
type PilotPlay = { picks: number[]; measurements: Sample[] };
export type PilotRecord = { protocol: string; seed: string; matches: PilotPlay[] };
const roster = ["openai/gpt-6-luna", "openai/gpt-6.2-sol", "google/gemini-4-carbon",
  "google/gemini-4-hydrogen", "openai/gpt-6.2-astra"];
const claudeRoster = ["anthropic/claude-opus-5.5", "anthropic/claude-fable-5.2",
  "openai/gpt-6.2-astra", "openai/gpt-6.2-sol", "google/gemini-4-carbon"];
const crossoverModels = ["anthropic/claude-fable-5.2", "openai/gpt-6-luna"];
const comparisonModels = ["anthropic/claude-fable-5.2", "anthropic/claude-opus-5.5", "google/gemini-4-hydrogen"];
export const MAX_PILOT_ACTIONS = 25_000;

export function pilotMode(protocol: string): PilotMode | undefined {
  if (FRIENDS_PROTOCOLS.includes(protocol)) return "friends";
  return (Object.keys(PILOT_PROTOCOLS) as PilotMode[]).find(mode => PILOT_PROTOCOLS[mode] === protocol);
}

export function pilotSchedule(mode: PilotMode, seed: string, count: number, protocol: string = PILOT_PROTOCOLS[mode]) {
  const seats = mode === "full" ? SEATS : FRIENDS_SEATS;
  if (pilotMode(protocol) !== mode || !/^[a-f0-9]{64}$/.test(seed) || !Number.isSafeInteger(count) ||
      count < seats.length || count > 30 || count % (mode === "full" ? 12 : seats.length) !== 0 ||
      (protocol === FRIENDS_BALANCED_PROTOCOL && count !== 15)) {
    throw new Error("Complete pilot blocks must rotate through every seat.");
  }
  const [a, b, c, d] = shuffled(roster.slice(0, 4), randomSource(seed + ":partnerships"));
  const partnerships = [[a, b, c, d], [a, c, b, d], [a, b, d, c]];
  const friendsRoster = mode === "friends-full" ? [...roster.slice(0, 4), "openai/gpt-6-luna@high"]
    : protocol === FRIENDS_CLAUDE_PROTOCOL ? claudeRoster : roster;
  const peers = protocol === FRIENDS_CROSSOVER_PROTOCOL
    ? shuffled([...new Set([...roster, ...claudeRoster])].filter(id => !crossoverModels.includes(id)),
      randomSource(seed + ":lineups")) : [];
  const [extraA, extraB] = shuffled(["openai/gpt-6.2-sol", "google/gemini-4-carbon"], randomSource(seed + ":extras"));
  const astra = "openai/gpt-6.2-astra";
  const luna = "openai/gpt-6-luna";
  const balancedLineups = shuffled([[astra, luna], [astra, extraA], [luna, extraB]], randomSource(seed + ":comparison"));
  return Array.from({ length: count / seats.length }, (_, block) => {
    const deck = createHash("sha256").update(seed + ":pilot:" + block).digest("hex");
    const lineup = protocol === FRIENDS_BALANCED_PROTOCOL ? [...comparisonModels, ...balancedLineups[block]]
      : peers.length ? [...crossoverModels, ...Array.from({ length: 3 }, (_, offset) =>
      peers[(block * 3 + offset) % peers.length])] : friendsRoster;
    const models = mode === "full" ? partnerships[block % partnerships.length]
      : shuffled(lineup, randomSource(deck + ":seats"));
    return seats.map(rotation => ({ seed: deck, models: seats.map(seat => models[(seat + rotation) % seats.length]) }));
  }).flat();
}

export const startPilot = (mode: PilotMode, seed: string): Match => mode === "full"
  ? newFullMatch(seed) : newFriendsMatch(mode === "friends-full", seed);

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

export function playPilot(match: Match, action: FriendsAction): Match {
  if (isFriendsState(match)) return applyFriendsAction(match, match.active.actor, action).match;
  if (action.type === "call-friend") throw new Error("Four-player matches have fixed partners.");
  return applyMatchAction(match, match.active.actor, action).match;
}

export function scorePilot(record: PilotRecord, previous?: ModelBoard): ModelBoard {
  const mode = pilotMode(record.protocol);
  if (!mode || !Array.isArray(record.matches)) throw new Error("Expected an archived format pilot.");
  const schedule = pilotSchedule(mode, record.seed, record.matches.length, record.protocol);
  const modelIds = schedule[0].models;
  const ratings = new Map((previous?.entries ?? []).map(entry => [entry.modelId, Math.round(entry.rating * 100)]));
  const wins = new Map((previous?.entries ?? []).map(entry => [entry.modelId, entry.wins]));
  const played = new Map((previous?.entries ?? []).map(entry => [entry.modelId, entry.matches]));
  const history = previous ? [...previous.history] : [{ round: 0,
    ratings: Object.fromEntries(modelIds.map(id => [id, START_RATING / 100])) }];
  const performance = Object.fromEntries(Object.entries(previous?.performance ?? {}).map(([id, samples]) => [id, [...samples]]));
  const pilot = { decisions: 0, fallbackTurns: 0, ...previous?.pilot };
  const prior = previous?.rounds ?? 0;
  for (const [index, { picks, measurements }] of record.matches.entries()) {
    const { seed, models } = schedule[index];
    if (!Array.isArray(picks) || picks.length > MAX_PILOT_ACTIONS || measurements.length !== models.length) {
      throw new Error("Unexpected pilot match.");
    }
    let match = startPilot(mode, seed);
    const turns = models.map(() => 0);
    for (const [turn, pick] of picks.entries()) {
      if (match.result) throw new Error("Unexpected action after the pilot match finished.");
      const { options, reference } = pilotTurn(match, turn);
      const action = pick === -1 && options.length > 1 ? reference : options[pick];
      if (!Number.isSafeInteger(pick) || !action) throw new Error("The pilot action is outside the legal shortlist.");
      if (options.length > 1) pilot.decisions++;
      if (pick === -1) pilot.fallbackTurns++;
      else if (options.length > 1) turns[match.active.actor]++;
      match = playPilot(match, action);
    }
    if (!match.result) throw new Error("The pilot match is incomplete.");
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
  const entries = rankEntries(VARIANT_BENCHMARK_MODELS.filter(model => ratings.has(model.id)).map(({ id, name, lab }) => ({
    modelId: id, name, lab, rating: ratings.get(id)! / 100, matches: played.get(id)!, wins: wins.get(id)!,
  })));
  return { mode, rounds: prior + schedule.length, entries, history, performance, pilot };
}
