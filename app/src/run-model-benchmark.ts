import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { deal, playCards } from "./game.js";
import { BENCHMARK_RULES, BENCHMARK_VERSION, EXPANDED_BENCHMARK_VERSION, gatewayChoice } from "./gateway-model.js";
import { TURN_MS } from "./room-state.js";
import { choices, observation, schedule, scoreBenchmark, validCampaign } from "./model-benchmark.js";
import type { BenchmarkRecord, BenchmarkRound } from "./model-benchmark.js";

const args = process.argv.slice(2);
const expanded = args[0] === "--expanded";
if (expanded) args.shift();
const [output, count = expanded ? "60" : "24", requestedSeed] = args;
const checkpoint = output + ".partial";
const saved = output && existsSync(checkpoint) ? JSON.parse(readFileSync(checkpoint, "utf8")) as {
  protocol: string; seed: string; rounds: (BenchmarkRound | null)[]; cost: number; unmeteredReserve?: number;
} : null;
const seed = requestedSeed ?? saved?.seed ?? randomBytes(32).toString("hex");
const rounds = Number(count);
const protocol = expanded ? EXPANDED_BENCHMARK_VERSION : BENCHMARK_VERSION;
if (!output || !validCampaign(protocol, rounds) || !/^[a-f0-9]{64}$/.test(seed)) {
  throw new Error("Use model-benchmark [--expanded] <output.json> [rounds] [64-character hex seed].");
}
const key = process.env.ARENA_MODEL_API_KEY_FILE ? readFileSync(process.env.ARENA_MODEL_API_KEY_FILE, "utf8").trim()
  : process.env.VERCEL_AI_GATEWAY_KEY ?? process.env.AI_GATEWAY_API_KEY;
if (!key) throw new Error("Set VERCEL_AI_GATEWAY_KEY or ARENA_MODEL_API_KEY_FILE.");
const limit = Number(process.env.ARENA_BENCHMARK_COST_LIMIT ?? "75");
if (!Number.isFinite(limit) || limit <= 0) throw new Error("Invalid benchmark cost limit.");
const concurrency = Number(process.env.ARENA_BENCHMARK_CONCURRENCY ?? (expanded ? "60" : "24"));
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 60) throw new Error("Invalid benchmark concurrency.");
if (existsSync(output)) throw new Error("Benchmark output already exists.");
if (saved && (saved.seed !== seed || saved.protocol !== protocol || saved.rounds.length !== rounds)) {
  throw new Error("The partial run uses a different seed or benchmark protocol.");
}
const scheduled = schedule(seed, rounds / 4, protocol);
const stop = new AbortController();
let cost = saved?.cost ?? 0;
let unmeteredReserve = saved?.unmeteredReserve ?? 0;
let inFlightReserve = 0;
let next = 0;
const results: (BenchmarkRound | null)[] = saved?.rounds ?? Array(rounds).fill(null);
let completed = results.filter(Boolean).length;

function saveProgress() {
  writeFileSync(checkpoint + ".next", JSON.stringify({ protocol, seed, rounds: results, cost, unmeteredReserve }),
    { mode: 0o600 });
  renameSync(checkpoint + ".next", checkpoint);
}

function turnElapsed(start: number, signal: AbortSignal): number {
  signal.throwIfAborted();
  const elapsed = performance.now() - start;
  if (elapsed >= TURN_MS) throw new Error("Benchmark turn expired before a move was accepted.");
  return elapsed;
}

function reserveRequest(position: object) {
  // Allow four times the most expensive roster model's listed token rates.
  // Byte counts and fixed overhead conservatively bound prompt tokens.
  const input = Buffer.byteLength(BENCHMARK_RULES + JSON.stringify(position)) + 4_096;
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
  while (game.phase !== "finished") {
    stop.signal.throwIfAborted();
    const turnStart = performance.now();
    const options = choices(game);
    let index = 0;
    if (options.length > 1) {
      const model = round.models[game.actor];
      const measured = measurements[game.actor];
      const start = performance.now();
      const turnSignal = AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(1,
        Math.floor(TURN_MS - turnElapsed(turnStart, stop.signal))))]);
      const position = observation(game, options);
      for (let attempt = 0; ; attempt++) {
        turnElapsed(turnStart, turnSignal);
        const reserve = reserveRequest(position);
        let result: Awaited<ReturnType<typeof gatewayChoice>> | undefined;
        try {
          try {
            result = await gatewayChoice(model, key!, BENCHMARK_RULES, position,
              AbortSignal.any([turnSignal, AbortSignal.timeout(45_000)]));
          } finally {
            inFlightReserve -= reserve;
            if (!result?.metered) unmeteredReserve += reserve;
          }
          cost += result.cost;
          record.cost += result.cost;
          measured.cost += result.cost;
          measured.metered &&= result.metered;
          turnElapsed(turnStart, turnSignal);
          if (!options[result.index]) {
            throw new Error(model + " did not choose a legal option (" + result.finish + ", output tokens " + result.outputTokens + ").");
          }
          index = result.index;
          record.decisions[game.actor]++;
          measured.ms += performance.now() - start;
          break;
        } catch (error) {
          turnElapsed(turnStart, turnSignal);
          if (!(error instanceof Error && error.message.includes("did not choose a legal option"))) measured.metered = false;
          if (attempt >= 2 || stop.signal.aborted || error instanceof Error && /HTTP (400|401|403|404)/.test(error.message)) throw error;
          record.retries++;
          await delay(350 * (attempt + 1), undefined, { signal: turnSignal });
        }
      }
    }
    const selection = options[index];
    turnDurationsMs.push(turnElapsed(turnStart, stop.signal));
    record.actions.push(selection);
    game = playCards(game, game.actor, selection).game;
  }
  record.measurements = measurements.map(({ cost, ms, metered }) => metered ? { cost, ms } : null);
  return record;
}

try {
  await Promise.all(Array.from({ length: Math.min(rounds, concurrency) }, async () => {
    while (next < rounds) {
      const index = next++;
      if (results[index]) continue;
      results[index] = await play(scheduled[index]);
      saveProgress();
      console.error("Completed round " + ++completed + "/" + rounds + " • gateway spend $" + cost.toFixed(2));
    }
  }));
  const finished = results.filter((round): round is BenchmarkRound => round !== null);
  const record: BenchmarkRecord = { protocol, seed, rounds: finished };
  const score = scoreBenchmark(record);
  writeFileSync(output, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ rounds: score.rounds, entries: score.entries,
    retries: finished.reduce((total, round) => total + round.retries, 0), cost, unmeteredReserve }));
} catch (error) {
  stop.abort();
  saveProgress();
  throw error;
}
