import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { deal, playCards } from "./game.js";
import { BENCHMARK_RULES, BENCHMARK_VERSION, gatewayChoice } from "./gateway-model.js";
import { choices, observation, schedule, scoreBenchmark } from "./model-benchmark.js";
import type { BenchmarkRecord, BenchmarkRound } from "./model-benchmark.js";

const [output, count = "24", requestedSeed] = process.argv.slice(2);
const checkpoint = output + ".partial";
const saved = output && existsSync(checkpoint) ? JSON.parse(readFileSync(checkpoint, "utf8")) as {
  protocol: string; seed: string; rounds: (BenchmarkRound | null)[]; cost: number;
} : null;
const seed = requestedSeed ?? saved?.seed ?? randomBytes(32).toString("hex");
const rounds = Number(count);
if (!output || !Number.isSafeInteger(rounds) || rounds < 12 || rounds > 144 ||
    rounds % 12 !== 0 || !/^[a-f0-9]{64}$/.test(seed)) {
  throw new Error("Use model-benchmark <output.json> [rounds in multiples of 12] [64-character hex seed].");
}
const key = process.env.ARENA_MODEL_API_KEY_FILE ? readFileSync(process.env.ARENA_MODEL_API_KEY_FILE, "utf8").trim()
  : process.env.VERCEL_AI_GATEWAY_KEY ?? process.env.AI_GATEWAY_API_KEY;
if (!key) throw new Error("Set VERCEL_AI_GATEWAY_KEY or ARENA_MODEL_API_KEY_FILE.");
const limit = Number(process.env.ARENA_BENCHMARK_COST_LIMIT ?? "75");
if (!Number.isFinite(limit) || limit <= 0) throw new Error("Invalid benchmark cost limit.");
if (existsSync(output)) throw new Error("Benchmark output already exists.");
if (saved && (saved.seed !== seed || saved.protocol !== BENCHMARK_VERSION || saved.rounds.length !== rounds)) {
  throw new Error("The partial run uses a different seed or benchmark protocol.");
}
const scheduled = schedule(seed, rounds / 4);
const stop = new AbortController();
let cost = saved?.cost ?? 0;
let next = 0;
const results: (BenchmarkRound | null)[] = saved?.rounds ?? Array(rounds).fill(null);
let completed = results.filter(Boolean).length;

function saveProgress() {
  writeFileSync(checkpoint + ".next", JSON.stringify({ protocol: BENCHMARK_VERSION, seed, rounds: results, cost }),
    { mode: 0o600 });
  renameSync(checkpoint + ".next", checkpoint);
}

async function play(round: typeof scheduled[number]): Promise<BenchmarkRound> {
  let game = deal(round.seed);
  const record: BenchmarkRound = { ...round, actions: [], decisions: [0, 0, 0, 0], retries: 0, cost: 0 };
  while (game.phase !== "finished") {
    stop.signal.throwIfAborted();
    const options = choices(game);
    let index = 0;
    if (options.length > 1) {
      const model = round.models[game.actor];
      for (let attempt = 0; ; attempt++) {
        if (cost >= limit) throw new Error("Gateway benchmark reached the configured spend limit.");
        try {
          const result = await gatewayChoice(model, key!, BENCHMARK_RULES, observation(game, options),
            AbortSignal.any([stop.signal, AbortSignal.timeout(45_000)]));
          cost += result.cost;
          record.cost += result.cost;
          if (!options[result.index]) {
            throw new Error(model + " did not choose a legal option (" + result.finish + ", output tokens " + result.outputTokens + ").");
          }
          index = result.index;
          record.decisions[game.actor]++;
          break;
        } catch (error) {
          if (attempt >= 2 || stop.signal.aborted || error instanceof Error && /HTTP (400|401|403|404)/.test(error.message)) throw error;
          record.retries++;
          await delay(350 * (attempt + 1), undefined, { signal: stop.signal });
        }
      }
    }
    const selection = options[index];
    record.actions.push(selection);
    game = playCards(game, game.actor, selection).game;
  }
  return record;
}

try {
  await Promise.all(Array.from({ length: Math.min(rounds, 24) }, async () => {
    while (next < rounds) {
      const index = next++;
      if (results[index]) continue;
      results[index] = await play(scheduled[index]);
      saveProgress();
      console.error("Completed round " + ++completed + "/" + rounds + " • gateway spend $" + cost.toFixed(2));
    }
  }));
  const finished = results.filter((round): round is BenchmarkRound => round !== null);
  const record: BenchmarkRecord = { protocol: BENCHMARK_VERSION, seed, rounds: finished };
  const score = scoreBenchmark(record);
  writeFileSync(output, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ rounds: score.rounds, entries: score.entries,
    retries: finished.reduce((total, round) => total + round.retries, 0), cost }));
} catch (error) {
  stop.abort();
  saveProgress();
  throw error;
}
