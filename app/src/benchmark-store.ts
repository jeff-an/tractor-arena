import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { transaction } from "./db.js";
import { BENCHMARK_REASONING_EFFORT, BENCHMARK_VERSION, EXPANDED_BENCHMARK_VERSION, VARIANT_BENCHMARK_VERSION,
  VARIANT_BENCHMARK_MODELS } from "./gateway-model.js";
import { refitBenchmarkRatings, scoreBenchmark } from "./model-benchmark.js";
import type { BenchmarkOutcome, BenchmarkRecord, ModelBoard } from "./model-benchmark.js";
import { FRIENDS_BALANCED_PROTOCOL, FRIENDS_FRONTIER_PROTOCOL, FRIENDS_PROTOCOLS, PILOT_PROTOCOLS,
  pilotMode, scorePilot } from "./model-match-benchmark.js";
import type { PilotRecord } from "./model-match-benchmark.js";
import type { RoomMode } from "./room-state.js";

const efforts = new Map(VARIANT_BENCHMARK_MODELS.map(model => [model.id, model.effort ?? BENCHMARK_REASONING_EFFORT]));
const quickProtocols = [BENCHMARK_VERSION, EXPANDED_BENCHMARK_VERSION, VARIANT_BENCHMARK_VERSION, PILOT_PROTOCOLS.quick];

async function latest(connection: Pick<pg.Pool, "query">, mode: RoomMode): Promise<ModelBoard | undefined> {
  const protocols = mode === "quick" ? quickProtocols : mode === "friends" ? FRIENDS_PROTOCOLS : [PILOT_PROTOCOLS[mode]];
  const { rows } = await connection.query<{ board: ModelBoard }>(
    "SELECT board FROM arena.model_benchmarks WHERE protocol = ANY($1::text[]) ORDER BY rounds DESC LIMIT 1",
    [protocols]);
  return rows[0]?.board;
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
  return legacyBoard(mode, await latest(pool, mode));
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

export async function modelStandings(pool: pg.Pool, mode: RoomMode, timePerTurn: boolean, variants = false, pilot = false) {
  const board = await latest(pool, mode);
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
    ...(pilot && board?.pilot ? { pilot: board.pilot } : {}),
  };
}

export async function addArchivedTurnCounts(pool: pg.Pool) {
  return replayArchive(pool, "backfill");
}

export async function refitModelRatings(pool: pg.Pool, preview: boolean) {
  return replayArchive(pool, preview ? "preview" : "refit");
}

async function replayArchive(pool: pg.Pool, operation: "backfill" | "preview" | "refit") {
  return transaction(pool, async client => {
    await client.query("SET LOCAL ROLE arena_owner");
    await client.query("LOCK TABLE arena.model_benchmarks IN SHARE ROW EXCLUSIVE MODE");
    const { rows } = await client.query<{ seed: string; record: BenchmarkRecord | PilotRecord; board: ModelBoard }>(
      "SELECT seed, record, board FROM arena.model_benchmarks WHERE protocol = ANY($1::text[]) ORDER BY rounds", [quickProtocols]);
    let previous: ModelBoard | undefined;
    let updated = 0;
    let refitAt: number | undefined;
    const outcomes: BenchmarkOutcome[] = [];
    for (const row of rows) {
      const tally = (outcome: BenchmarkOutcome) => outcomes.push(outcome);
      let scored: ModelBoard;
      if ("matches" in row.record) scored = scorePilot(row.record, previous, tally);
      else {
        const { cost: _, ...board } = scoreBenchmark(row.record, previous, tally);
        scored = board;
      }
      const board = row.board.ratingRefit === "team-logistic-v1" ? refitBenchmarkRatings(scored, outcomes) : scored;
      if (board.ratingRefit) refitAt = board.rounds;
      if (!isDeepStrictEqual(publicBoard("quick", row.board), publicBoard("quick", board))) {
        throw new Error("The archive does not reproduce the published model ratings.");
      }
      if (operation === "backfill" && board.performance && !isDeepStrictEqual(row.board.performance, board.performance)) {
        await client.query(`UPDATE arena.model_benchmarks
          SET board = jsonb_set(board, '{performance}', $2::jsonb) WHERE seed = $1`,
        [row.seed, JSON.stringify(board.performance)]);
        updated++;
      }
      previous = board;
    }
    if (operation === "backfill") return { updated, rounds: previous?.rounds ?? 0 };
    if (!previous) throw new Error("There are no published rounds to refit.");
    if (refitAt !== undefined) return { applied: false, refitAt, rounds: previous.rounds, entries: previous.entries };
    const board = refitBenchmarkRatings(previous, outcomes);
    if (operation === "refit") {
      await client.query("UPDATE arena.model_benchmarks SET board = $2 WHERE seed = $1",
        [rows.at(-1)!.seed, JSON.stringify(board)]);
    }
    return { applied: operation === "refit", rounds: board.rounds, before: previous.entries, entries: board.entries };
  });
}

export async function publishModelBenchmark(pool: pg.Pool, record: BenchmarkRecord | PilotRecord) {
  return transaction(pool, async client => {
    await client.query("SET LOCAL ROLE arena_owner");
    const mode = pilotMode(record?.protocol) ?? "quick";
    // One writer appends to the model rating history at a time.
    await client.query("LOCK TABLE arena.model_benchmarks IN SHARE ROW EXCLUSIVE MODE");
    const { rows } = await client.query<{ record: BenchmarkRecord | PilotRecord }>(
      "SELECT record FROM arena.model_benchmarks WHERE seed = $1", [record?.seed]);
    if (rows[0]) {
      if (JSON.stringify(await roundTrip(client, record)) !== JSON.stringify(rows[0].record)) {
        throw new Error("This benchmark seed already has a different published record.");
      }
      return await latest(client, mode);
    }
    const previous = await latest(client, mode);
    let board: ModelBoard;
    if ("matches" in record && pilotMode(record.protocol)) {
      board = scorePilot(record, previous, undefined, true);
    } else {
      if (!("rounds" in record) || !Array.isArray(record.rounds) || !record.rounds.every(round => Array.isArray(round?.turnDurationsMs))) {
        throw new Error("New benchmark records require a duration for every turn.");
      }
      const { cost: _, ...scored } = scoreBenchmark(record, previous);
      board = scored;
    }
    // Keep older readers on the latest five-player board during rollout and rollback.
    const boardProtocol = record.protocol === FRIENDS_FRONTIER_PROTOCOL ? FRIENDS_BALANCED_PROTOCOL : record.protocol;
    await client.query("INSERT INTO arena.model_benchmarks (seed, protocol, record, board, rounds) VALUES ($1, $2, $3, $4, $5)",
      [record.seed, boardProtocol, JSON.stringify(record), JSON.stringify(board), board.rounds]);
    return board;
  });
}

async function roundTrip(client: pg.PoolClient, record: BenchmarkRecord | PilotRecord) {
  // Compare using Postgres JSONB's canonical key order.
  const { rows } = await client.query<{ record: BenchmarkRecord | PilotRecord }>("SELECT $1::jsonb AS record", [JSON.stringify(record)]);
  return rows[0].record;
}
