import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { transaction } from "./db.js";
import { BENCHMARK_REASONING_EFFORT, BENCHMARK_VERSION, EXPANDED_BENCHMARK_VERSION, VARIANT_BENCHMARK_VERSION,
  VARIANT_BENCHMARK_MODELS } from "./gateway-model.js";
import { scoreBenchmark } from "./model-benchmark.js";
import type { BenchmarkRecord, ModelBoard } from "./model-benchmark.js";
import type { RoomMode } from "./room-state.js";

const efforts = new Map(VARIANT_BENCHMARK_MODELS.map(model => [model.id, model.effort ?? BENCHMARK_REASONING_EFFORT]));

async function latest(connection: Pick<pg.Pool, "query">): Promise<ModelBoard | undefined> {
  const { rows } = await connection.query<{ board: ModelBoard }>(
    "SELECT board FROM arena.model_benchmarks WHERE protocol IN ($1, $2, $3) ORDER BY rounds DESC LIMIT 1",
    [BENCHMARK_VERSION, EXPANDED_BENCHMARK_VERSION, VARIANT_BENCHMARK_VERSION]);
  return rows[0]?.board;
}

async function boardForMode(pool: pg.Pool, mode: RoomMode) {
  return mode === "quick" ? await latest(pool) : undefined;
}

function publicBoard(mode: RoomMode, board: ModelBoard | undefined) {
  return { mode, rounds: board?.rounds ?? 0, entries: board?.entries ?? [], history: board?.history ?? [] };
}

function legacyBoard(mode: RoomMode, board: ModelBoard | undefined) {
  const result = publicBoard(mode, board);
  return { ...result, entries: result.entries.map(entry => efforts.get(entry.modelId) === "high"
    ? { ...entry, name: entry.name + " (High)" } : entry) };
}

export async function modelLeaderboard(pool: pg.Pool, mode: RoomMode) {
  return legacyBoard(mode, await boardForMode(pool, mode));
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

export async function modelStandings(pool: pg.Pool, mode: RoomMode, timePerTurn: boolean, variants = false) {
  const board = await boardForMode(pool, mode);
  const measurements = Object.entries(board?.performance ?? {}).flatMap(([modelId, samples]) => {
    if (!samples.length) return [];
    const turnSamples = samples.filter(sample => sample.turns !== undefined);
    const measuredTurns = turnSamples.reduce((total, sample) => total + sample.turns!, 0);
    return [{
      modelId, sampleRounds: samples.length,
      medianCost: median(samples.map(sample => sample.cost)),
      medianSeconds: median(samples.map(sample => sample.ms)) / 1000,
      ...(timePerTurn && measuredTurns > 0 ? { measuredTurns,
        averageTurnSeconds: turnSamples.reduce((total, sample) => total + sample.ms, 0) / (1000 * measuredTurns) } : {}),
    }];
  });
  const modelEfforts = Object.fromEntries((board?.entries ?? []).map(entry =>
    [entry.modelId, efforts.get(entry.modelId) ?? BENCHMARK_REASONING_EFFORT]));
  const uniformEffort = new Set(Object.values(modelEfforts));
  return {
    ...(variants ? publicBoard(mode, board) : legacyBoard(mode, board)),
    requestedReasoningEffort: uniformEffort.size === 1 ? [...uniformEffort][0] : null,
    measurements,
    ...(variants ? { reasoningEfforts: modelEfforts } : {}),
  };
}

export async function addArchivedTurnCounts(pool: pg.Pool) {
  return transaction(pool, async client => {
    await client.query("SET LOCAL ROLE arena_owner");
    await client.query("LOCK TABLE arena.model_benchmarks IN SHARE ROW EXCLUSIVE MODE");
    const { rows } = await client.query<{ seed: string; record: BenchmarkRecord; board: ModelBoard }>(
      "SELECT seed, record, board FROM arena.model_benchmarks ORDER BY rounds");
    let previous: ModelBoard | undefined;
    let updated = 0;
    for (const row of rows) {
      const { cost: _, ...board } = scoreBenchmark(row.record, previous);
      if (!isDeepStrictEqual(publicBoard("quick", row.board), publicBoard("quick", board))) {
        throw new Error("The archive does not reproduce the published model ratings.");
      }
      if (board.performance && !isDeepStrictEqual(row.board.performance, board.performance)) {
        await client.query(`UPDATE arena.model_benchmarks
          SET board = jsonb_set(board, '{performance}', $2::jsonb) WHERE seed = $1`,
        [row.seed, JSON.stringify(board.performance)]);
        updated++;
      }
      previous = board;
    }
    return { updated, rounds: previous?.rounds ?? 0 };
  });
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
    if (!Array.isArray(record?.rounds) || !record.rounds.every(round => Array.isArray(round?.turnDurationsMs))) {
      throw new Error("New benchmark records require a duration for every turn.");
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
