import type pg from "pg";
import { transaction } from "./db.js";
import { BENCHMARK_REASONING_EFFORT, BENCHMARK_VERSION, EXPANDED_BENCHMARK_VERSION } from "./gateway-model.js";
import { scoreBenchmark } from "./model-benchmark.js";
import type { BenchmarkRecord, ModelBoard } from "./model-benchmark.js";
import type { RoomMode } from "./room-state.js";

async function latest(connection: Pick<pg.Pool, "query">): Promise<ModelBoard | undefined> {
  const { rows } = await connection.query<{ board: ModelBoard }>(
    "SELECT board FROM arena.model_benchmarks WHERE protocol IN ($1, $2) ORDER BY (protocol = $2) DESC, rounds DESC LIMIT 1",
    [BENCHMARK_VERSION, EXPANDED_BENCHMARK_VERSION]);
  return rows[0]?.board;
}

async function boardForMode(pool: pg.Pool, mode: RoomMode) {
  return mode === "quick" ? await latest(pool) : undefined;
}

function publicBoard(mode: RoomMode, board: ModelBoard | undefined) {
  return { mode, rounds: board?.rounds ?? 0, entries: board?.entries ?? [], history: board?.history ?? [] };
}

export async function modelLeaderboard(pool: pg.Pool, mode: RoomMode) {
  return publicBoard(mode, await boardForMode(pool, mode));
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

export async function modelStandings(pool: pg.Pool, mode: RoomMode) {
  const board = await boardForMode(pool, mode);
  const measurements = Object.entries(board?.performance ?? {}).flatMap(([modelId, samples]) => samples.length ? [{
    modelId, sampleRounds: samples.length,
    medianCost: median(samples.map(sample => sample.cost)),
    medianSeconds: median(samples.map(sample => sample.ms)) / 1000,
  }] : []);
  return { ...publicBoard(mode, board), requestedReasoningEffort: board ? BENCHMARK_REASONING_EFFORT : null, measurements };
}

export async function publishModelBenchmark(pool: pg.Pool, record: BenchmarkRecord) {
  return transaction(pool, async client => {
    await client.query("SET LOCAL ROLE arena_owner");
    // One writer appends to the model rating history at a time.
    await client.query("LOCK TABLE arena.model_benchmarks IN SHARE ROW EXCLUSIVE MODE");
    const { rows } = await client.query<{ record: BenchmarkRecord }>(
      "SELECT record FROM arena.model_benchmarks WHERE seed = $1", [record?.seed]);
    if (rows[0]) {
      if (JSON.stringify(await roundTrip(client, record)) !== JSON.stringify(rows[0].record)) {
        throw new Error("This benchmark seed already has a different published record.");
      }
      return await latest(client);
    }
    const { cost: _, ...board } = scoreBenchmark(record, await latest(client));
    await client.query("INSERT INTO arena.model_benchmarks (seed, protocol, record, board, rounds) VALUES ($1, $2, $3, $4, $5)",
      [record.seed, record.protocol, JSON.stringify(record), JSON.stringify(board), board.rounds]);
    return board;
  });
}

async function roundTrip(client: pg.PoolClient, record: BenchmarkRecord) {
  // Compare using Postgres JSONB's canonical key order.
  const { rows } = await client.query<{ record: BenchmarkRecord }>("SELECT $1::jsonb AS record", [JSON.stringify(record)]);
  return rows[0].record;
}
