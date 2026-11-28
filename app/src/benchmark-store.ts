import type pg from "pg";
import { transaction } from "./db.js";
import { BENCHMARK_VERSION } from "./gateway-model.js";
import { scoreBenchmark } from "./model-benchmark.js";
import type { BenchmarkRecord, ModelBoard } from "./model-benchmark.js";
import type { RoomMode } from "./room-state.js";

async function latest(connection: Pick<pg.Pool, "query">): Promise<ModelBoard | undefined> {
  const { rows } = await connection.query<{ board: ModelBoard }>(
    "SELECT board FROM arena.model_benchmarks WHERE protocol = $1 ORDER BY rounds DESC LIMIT 1", [BENCHMARK_VERSION]);
  return rows[0]?.board;
}

export async function modelLeaderboard(pool: pg.Pool, mode: RoomMode) {
  return (mode === "quick" ? await latest(pool) : undefined) ?? { mode, rounds: 0, entries: [], history: [] };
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
