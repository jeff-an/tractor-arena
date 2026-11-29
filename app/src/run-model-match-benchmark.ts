import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { BENCHMARK_RULES, COMPACT_TIMED_INFERENCE, FRIENDS_BENCHMARK_RULES, gatewayChoice, gatewayCompletionLimit, gatewayPrompt,
  timedGatewayModel, TIMED_INFERENCE, VARIANT_BENCHMARK_MODELS } from "./gateway-model.js";
import { FRIENDS_BALANCED_PROTOCOL, FRIENDS_CLAUDE_PROTOCOL, FRIENDS_CROSSOVER_PROTOCOL, FRIENDS_FRONTIER_PROTOCOL, MAX_PILOT_ACTIONS, PILOT_PROTOCOLS,
  pilotSchedule, pilotTurn, replayPilotAction, scorePilot, startPilot } from "./model-match-benchmark.js";
import type { PilotMode, PilotRecord } from "./model-match-benchmark.js";
import { turnMs } from "./room-state.js";

const [format, output, countText, option] = process.argv.slice(2);
const friendsProtocol = option === "--claude" ? FRIENDS_CLAUDE_PROTOCOL
  : option === "--crossover" ? FRIENDS_CROSSOVER_PROTOCOL
  : option === "--frontier" ? FRIENDS_FRONTIER_PROTOCOL
  : option === "--balance" ? FRIENDS_BALANCED_PROTOCOL : undefined;
if (!Object.hasOwn(PILOT_PROTOCOLS, format ?? "") || !output || !countText ||
    (option !== undefined && (format !== "friends" || !friendsProtocol))) {
  throw new Error("Use model-match-benchmark <quick|full|friends|friends-full> <output.json> <count> [--claude|--crossover|--balance|--frontier for friends].");
}
if (existsSync(output)) throw new Error("Benchmark output already exists.");
const mode = format as PilotMode;
const protocol = friendsProtocol ?? PILOT_PROTOCOLS[mode];
const checkpoint = output + ".partial";
const compactCheckpointProtocol = protocol + ":compact-gemini-draw";
type Usage = Record<string, { requests: number; input: number; cached: number }>;
type Latency = Record<string, { decisions: number; onTime: number; deadline: number; invalid: number; maxMs: number }>;
const saved = existsSync(checkpoint) ? JSON.parse(readFileSync(checkpoint, "utf8")) as {
  record: PilotRecord; cost: number; unmetered: number; pending: number; usage?: Usage; latency?: Latency;
} : null;
const seed = saved?.record.seed ?? randomBytes(32).toString("hex");
const schedule = pilotSchedule(mode, seed, Number(countText), protocol);
const parallelism = Number(process.env.ARENA_PILOT_PARALLELISM ?? schedule.length);
if (!Number.isSafeInteger(parallelism) || parallelism < 1) throw new Error("Set pilot parallelism to a positive integer.");
const catalogue = new Map(VARIANT_BENCHMARK_MODELS.map(model => [model.id, model]));
if (saved && (saved.record.protocol !== (saved.record.compactGeminiDraw ? compactCheckpointProtocol : protocol) ||
    saved.record.matches.length !== schedule.length)) {
  throw new Error("The partial run uses a different mode or match count.");
}
const key = process.env.ARENA_MODEL_API_KEY_FILE ? readFileSync(process.env.ARENA_MODEL_API_KEY_FILE, "utf8").trim()
  : process.env.VERCEL_AI_GATEWAY_KEY;
const limit = Number(process.env.ARENA_BENCHMARK_COST_LIMIT);
if (!key || !Number.isFinite(limit) || limit <= 0) throw new Error("Set the gateway key and an explicit pilot spend limit.");

const competition = saved ? Boolean(saved.record.competition) : mode === "quick" || process.env.ARENA_COMPETITION_PLAY !== "0";
const record: PilotRecord = saved ? { ...saved.record, protocol } : { protocol, seed, ...(competition ? { competition: true } : {}),
  inference: TIMED_INFERENCE, compactGeminiDraw: true,
  matches: schedule.map(({ models }) => ({ picks: [], measurements: models.map(() => ({ cost: 0, ms: 0, turns: 0 })),
    ...(competition ? { turnDurationsMs: [] } : {}) })) };
const inference = record.compactGeminiDraw ? COMPACT_TIMED_INFERENCE : record.inference;
const timed = Boolean(inference);
let cost = saved?.cost ?? 0;
let unmetered = (saved?.unmetered ?? 0) + (saved?.pending ?? 0);
let pending = 0;
const usage: Usage = saved?.usage ?? {};
const latency: Latency = saved?.latency ?? {};
let completed = 0;
const stop = new AbortController();
const rules = mode === "quick" ? BENCHMARK_RULES : mode === "full"
  ? BENCHMARK_RULES.replace("Play a four-player Tractor (Sheng Ji) round.", "Play a four-player Tractor (Sheng Ji) full match.")
  : FRIENDS_BENCHMARK_RULES;
const prompt = rules + (mode === "friends" || mode === "quick" ? "" :
  "\nPlayers may declare one or two identical cards of the current level or pass. Two cards overcall a single. " +
  "The winning side advances levels. At Joker only jokers are trump, and a successful defense ends the match. " +
  (mode === "full" ? "Partners share a level." : "Each seat has its own level. A solo dealer's defending level gain is doubled."));

const prices = new Map<string, { input: number; output: number }>();
try {
  const response = await fetch("https://ai-gateway.vercel.sh/v1/models", {
    signal: AbortSignal.timeout(7_000), redirect: "error",
  });
  if (response.ok) {
    const { data } = await response.json() as { data: { id: string; pricing?: Record<string, string> }[] };
    for (const { id, pricing } of data) {
      const input = Math.max(Number(pricing?.input), Number(pricing?.input_cache_write ?? 0));
      const output = Number(pricing?.output);
      if (input > 0 && output > 0 && Number.isFinite(input + output)) prices.set(id, { input, output });
    }
  }
} catch {
  // Fall back to the conservative default rates when the public catalogue is unavailable.
}

function save() {
  // An older runner rejects this checkpoint. Completed archives retain the original scoring protocol.
  const partial = record.compactGeminiDraw ? { ...record, protocol: compactCheckpointProtocol } : record;
  writeFileSync(checkpoint + ".next", JSON.stringify({ record: partial, cost, unmetered, pending, usage, latency }),
    { mode: 0o600 });
  renameSync(checkpoint + ".next", checkpoint);
}

async function runMatch(index: number) {
  const { models, seed } = schedule[index];
  const session = record.seed + ":" + index;
  const { picks, measurements, turnDurationsMs } = record.matches[index];
  let match = startPilot(mode, seed, competition);
  for (const [turn, pick] of picks.entries()) {
    const { options, reference } = pilotTurn(match, turn);
    match = replayPilotAction(match, pick === -1 ? reference : options[pick], turnDurationsMs?.[turn], pick === -1);
  }
  while (!match.result) {
    stop.signal.throwIfAborted();
    if (picks.length >= MAX_PILOT_ACTIONS) throw new Error("A pilot match exceeded the action cap.");
    const start = performance.now();
    const budget = turnMs(match);
    const { options, reference, observation } = pilotTurn(match, picks.length);
    const measured = measurements[match.active.actor];
    const model = catalogue.get(models[match.active.actor])!;
    let pick = 0;
    if (options.length > 1) {
      pick = -1;
      const baseModel = model.gatewayId ?? model.id;
      const gatewayId = timed ? timedGatewayModel(baseModel, model.effort) : baseModel;
      const price = prices.get(gatewayId) ?? { input: 32 / 1_000_000, output: 160 / 1_000_000 };
      const { system, content } = gatewayPrompt(gatewayId, prompt, observation, inference);
      const inputBytes = Buffer.byteLength(system + content);
      const reserve = ((inputBytes + 4_096) * price.input + gatewayCompletionLimit(gatewayId, timed) * price.output) * 1.25;
      const deadline = AbortSignal.timeout(budget);
      for (let attempt = 0; attempt < 2 && !deadline.aborted; attempt++) {
        stop.signal.throwIfAborted();
        if (cost + unmetered + pending + reserve > limit) throw new Error("Reached the pilot spend limit.");
        pending += reserve;
        save();
        let response: Awaited<ReturnType<typeof gatewayChoice>> | undefined;
        try {
          // Give late responses a bounded window to report cost. A reply
          // after the original turn deadline still counts as a reference move.
          response = await gatewayChoice(gatewayId, key!, prompt, observation,
            AbortSignal.any([stop.signal, AbortSignal.timeout(Math.min(45_000, budget + 15_000))]),
            model.effort, session, inference);
        } catch (error) {
          if (error instanceof Error && /HTTP 40[0-4]\b/.test(error.message)) throw error;
        } finally {
          pending -= reserve;
          if (!response?.metered) unmetered += reserve;
        }
        if (!response) continue;
        const tokens = usage[model.id] ??= { requests: 0, input: 0, cached: 0 };
        tokens.requests++;
        tokens.input += response.inputTokens ?? 0;
        tokens.cached += response.cachedInputTokens ?? 0;
        cost += response.cost;
        measured.cost += response.cost;
        if (deadline.aborted || performance.now() - start >= budget || !options[response.index]) continue;
        pick = response.index;
        measured.ms += performance.now() - start;
        measured.turns++;
        break;
      }
    }
    picks.push(pick);
    const elapsed = Math.min(budget, Math.floor(performance.now() - start));
    if (options.length > 1) {
      const stats = latency[model.id] ??= { decisions: 0, onTime: 0, deadline: 0, invalid: 0, maxMs: 0 };
      stats.decisions++;
      stats.maxMs = Math.max(stats.maxMs, elapsed);
      if (pick !== -1) stats.onTime++;
      else if (elapsed === budget) stats.deadline++;
      else stats.invalid++;
    }
    turnDurationsMs?.push(elapsed);
    const roundsBefore = match.deals.length;
    match = replayPilotAction(match, pick === -1 ? reference : options[pick], competition ? elapsed : undefined, pick === -1);
    save();
    if (match.deals.length > roundsBefore && mode !== "friends" && match.deals.length % 5 === 0) {
      console.error(mode + " match " + (index + 1) + " reached round " + match.deals.length + " · $" + cost.toFixed(2));
    }
  }
  console.error(mode + " completed " + ++completed + "/" + schedule.length + " · $" + cost.toFixed(2));
}

try {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(parallelism, schedule.length) }, async () => {
    while (next < schedule.length) await runMatch(next++);
  }));
  const board = scorePilot(record);
  writeFileSync(output, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ mode, matches: board.rounds, ...board.pilot, cost, unmetered, usage, latency }));
} catch (error) {
  stop.abort();
  save();
  throw error;
}
