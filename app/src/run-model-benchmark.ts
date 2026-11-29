import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { deal, playCards } from "./game.js";
import { BENCHMARK_RULES, BENCHMARK_VERSION, EXPANDED_BENCHMARK_VERSION, VARIANT_BENCHMARK_VERSION,
  benchmarkModels, gatewayChoice, gatewayMessages } from "./gateway-model.js";
import { TURN_MS } from "./room-state.js";
import { choices, observation, schedule, scoreBenchmark, validCampaign } from "./model-benchmark.js";
import type { BenchmarkRecord, BenchmarkRound } from "./model-benchmark.js";
import { usesModelConversation } from "./model-conversation.js";
import type { ModelConversation } from "./model-conversation.js";

const args = process.argv.slice(2);
const expanded = args[0] === "--expanded";
const variants = args[0] === "--variants";
if (expanded || variants) args.shift();
const [output, count = variants ? "72" : expanded ? "60" : "24", requestedSeed] = args;
const checkpoint = output + ".partial";
const saved = output && existsSync(checkpoint) ? JSON.parse(readFileSync(checkpoint, "utf8")) as {
  protocol: string; seed: string; rounds: (BenchmarkRound | null)[]; cost: number; unmeteredReserve?: number; failedAttempts?: number[];
  appendModelTurns?: true;
} : null;
const seed = requestedSeed ?? saved?.seed ?? randomBytes(32).toString("hex");
const rounds = Number(count);
const protocol = variants ? VARIANT_BENCHMARK_VERSION : expanded ? EXPANDED_BENCHMARK_VERSION : BENCHMARK_VERSION;
const appendTurns = saved ? saved.appendModelTurns === true : true;
const checkpointProtocol = appendTurns ? protocol + ":append-model-turns" : protocol;
if (!output || !validCampaign(protocol, rounds) || !/^[a-f0-9]{64}$/.test(seed)) {
  throw new Error("Use model-benchmark [--expanded|--variants] <output.json> [rounds] [64-character hex seed].");
}
const key = process.env.ARENA_MODEL_API_KEY_FILE ? readFileSync(process.env.ARENA_MODEL_API_KEY_FILE, "utf8").trim()
  : process.env.VERCEL_AI_GATEWAY_KEY ?? process.env.AI_GATEWAY_API_KEY;
if (!key) throw new Error("Set VERCEL_AI_GATEWAY_KEY or ARENA_MODEL_API_KEY_FILE.");
const limit = Number(process.env.ARENA_BENCHMARK_COST_LIMIT ?? "75");
if (!Number.isFinite(limit) || limit <= 0) throw new Error("Invalid benchmark cost limit.");
const concurrency = Number(process.env.ARENA_BENCHMARK_CONCURRENCY ?? (expanded ? "60" : "24"));
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 60) throw new Error("Invalid benchmark concurrency.");
if (existsSync(output)) throw new Error("Benchmark output already exists.");
if (saved && (saved.seed !== seed || saved.protocol !== checkpointProtocol || saved.rounds.length !== rounds)) {
  throw new Error("The partial run uses a different seed or benchmark protocol.");
}
const scheduled = schedule(seed, rounds / 4, protocol);
const models = new Map(benchmarkModels(protocol).map(model => [model.id, model]));
const stop = new AbortController();
let cost = saved?.cost ?? 0;
let unmeteredReserve = saved?.unmeteredReserve ?? 0;
let inFlightReserve = 0;
let next = 0;
const results: (BenchmarkRound | null)[] = saved?.rounds ?? Array(rounds).fill(null);
const failedAttempts = saved?.failedAttempts ?? Array<number>(rounds).fill(0);
const pending = scheduled.flatMap((_, index) => results[index] ? [] : [index]);
let completed = results.filter(Boolean).length;
const MAX_ROUND_ATTEMPTS = 3;
class UnscoredRound extends Error {}

function saveProgress() {
  writeFileSync(checkpoint + ".next", JSON.stringify({ protocol: checkpointProtocol, seed, rounds: results, cost,
    unmeteredReserve, failedAttempts, ...(appendTurns ? { appendModelTurns: true } : {}) }),
    { mode: 0o600 });
  renameSync(checkpoint + ".next", checkpoint);
}

function turnElapsed(start: number, signal: AbortSignal, model: string): number {
  stop.signal.throwIfAborted();
  const elapsed = performance.now() - start;
  if (signal.aborted || elapsed >= TURN_MS) throw new UnscoredRound("Turn deadline expired (" + model + ").");
  return elapsed;
}

function reserveRequest(inputBytes: number) {
  // Allow four times the most expensive roster model's listed token rates.
  // Byte counts and fixed overhead conservatively bound prompt tokens.
  const input = inputBytes + 4_096;
  const reserve = (input * 32 + 2_048 * 160) / 1_000_000;
  if (cost + unmeteredReserve + inFlightReserve + reserve > limit) {
    throw new Error("Gateway benchmark reached the configured spend limit.");
  }
  inFlightReserve += reserve;
  return reserve;
}

async function play(round: typeof scheduled[number]): Promise<BenchmarkRound> {
  let game = deal(round.seed);
  const turnDurationsMs: number[] = [];
  const record: BenchmarkRound = { ...round, actions: [], decisions: [0, 0, 0, 0], retries: 0, cost: 0, turnDurationsMs };
  const measurements = round.models.map(() => ({ cost: 0, ms: 0, metered: true }));
  const conversations: (ModelConversation | undefined)[] = [];
  while (game.phase !== "finished") {
    stop.signal.throwIfAborted();
    const turnStart = performance.now();
    const options = choices(game);
    const model = models.get(round.models[game.actor])!;
    let index = 0;
    if (options.length > 1) {
      const measured = measurements[game.actor];
      const start = performance.now();
      const turnSignal = AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(1,
        Math.floor(TURN_MS - turnElapsed(turnStart, stop.signal, model.id))))]);
      const position = observation(game, options);
      const gatewayId = model.gatewayId ?? model.id;
      const turn = appendTurns && usesModelConversation(gatewayId) ? {
        previous: conversations[game.actor], tricks: game.tricks,
      } : undefined;
      const { messages } = gatewayMessages(gatewayId, BENCHMARK_RULES, position, undefined, turn);
      const inputBytes = Buffer.byteLength(JSON.stringify(messages));
      for (let attempt = 0; ; attempt++) {
        turnElapsed(turnStart, turnSignal, model.id);
        const reserve = reserveRequest(inputBytes);
        let result: Awaited<ReturnType<typeof gatewayChoice>> | undefined;
        try {
          try {
            result = await gatewayChoice(gatewayId, key!, BENCHMARK_RULES, position,
              AbortSignal.any([turnSignal, AbortSignal.timeout(45_000)]), model.effort,
              turn ? seed + ":" + round.seed + ":" + game.actor : undefined, undefined, turn);
          } finally {
            inFlightReserve -= reserve;
            if (!result?.metered) unmeteredReserve += reserve;
          }
          cost += result.cost;
          record.cost += result.cost;
          measured.cost += result.cost;
          measured.metered &&= result.metered;
          turnElapsed(turnStart, turnSignal, model.id);
          if (!options[result.index]) {
            throw new Error(model.id + " did not choose a legal option (" + result.finish + ", output tokens " + result.outputTokens + ").");
          }
          index = result.index;
          conversations[game.actor] = result.conversation;
          record.decisions[game.actor]++;
          measured.ms += performance.now() - start;
          break;
        } catch (error) {
          turnElapsed(turnStart, turnSignal, model.id);
          if (!(error instanceof Error && error.message.includes("did not choose a legal option"))) measured.metered = false;
          if (error instanceof Error && /HTTP (400|401|403|404)/.test(error.message)) throw error;
          if (attempt >= 2) throw new UnscoredRound("Gateway retries exhausted (" + model.id + ").");
          record.retries++;
          try {
            await delay(350 * (attempt + 1), undefined, { signal: turnSignal });
          } catch {
            turnElapsed(turnStart, turnSignal, model.id);
          }
        }
      }
    }
    const selection = options[index];
    turnDurationsMs.push(turnElapsed(turnStart, stop.signal, model.id));
    record.actions.push(selection);
    game = playCards(game, game.actor, selection).game;
  }
  record.measurements = measurements.map(({ cost, ms, metered }) => metered ? { cost, ms } : null);
  return record;
}

try {
  await Promise.all(Array.from({ length: Math.min(rounds, concurrency) }, async () => {
    while (next < pending.length) {
      const index = pending[next++];
      if (failedAttempts[index] >= MAX_ROUND_ATTEMPTS) continue;
      try {
        results[index] = await play(scheduled[index]);
        saveProgress();
        console.error("Completed round " + ++completed + "/" + rounds + " • gateway spend $" + cost.toFixed(2));
      } catch (error) {
        if (!(error instanceof UnscoredRound)) throw error;
        failedAttempts[index]++;
        const retry = failedAttempts[index] < MAX_ROUND_ATTEMPTS;
        if (retry) pending.push(index);
        saveProgress();
        console.error("Round " + (index + 1) + ": " + error.message + (retry ? " Requeued." : " Attempts exhausted."));
      }
    }
  }));
  const finished = results.filter((round): round is BenchmarkRound => round !== null);
  if (finished.length !== scheduled.length) throw new Error("The balanced campaign did not finish. Completed rounds were saved.");
  const record: BenchmarkRecord = { protocol, seed, rounds: finished, ...(appendTurns ? { appendModelTurns: true } : {}) };
  const score = scoreBenchmark(record);
  writeFileSync(output, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ rounds: score.rounds, entries: score.entries,
    retries: finished.reduce((total, round) => total + round.retries, 0), cost, unmeteredReserve, unscoredAttempts: failedAttempts.reduce((total, attempts) => total + attempts, 0) }));
} catch (error) {
  unmeteredReserve += inFlightReserve;
  stop.abort();
  saveProgress();
  throw error;
}
