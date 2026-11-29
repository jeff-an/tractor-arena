import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Accounts } from "../src/accounts.js";
import { makePool } from "../src/db.js";
import { tableSeats } from "../src/room-state.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const database = process.env.ARENA_TEST_DATABASE_URL;
if (!database || new URL(database).hostname !== "127.0.0.1") {
  throw new Error("Run the conformance check with the disposable Postgres harness.");
}
process.env.DATABASE_URL = database;
const key = randomBytes(32);
const pool = makePool();
const store = new ArenaStore(pool, key);
const reference = [process.execPath, resolve("dist/src/runner.js")];
const argumentsForRunner = process.argv.slice(2);
const ranked = argumentsForRunner[0] === "--ranked";
const registered = ranked || argumentsForRunner[0] === "--registered";
if (registered) argumentsForRunner.shift();
const flag = argumentsForRunner[0];
const mode = flag === "--full" ? "full" : flag === "--friends" ? "friends" : flag === "--friends-full" ? "friends-full" : "quick";
const full = mode.endsWith("full");
const candidate = argumentsForRunner.slice(mode === "quick" ? 0 : 1);
const competition = candidate[0] === "--competition-play";
const progressive = competition || candidate[0] === "--progressive-draw";
if (progressive) candidate.shift();
const seats = tableSeats(mode);
const companions = seats.slice(1).map((i) => "arena-check-companion-" + i);
const children: ChildProcess[] = [];
let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
const lifetime = new AbortController();

try {
  const candidateId = "arena-check-candidate";
  const accounts = new Accounts(pool);
  const owner = registered ? await accounts.owner(await accounts.signIn({ subject: "local-conformance", email: "check@example.test" })) : null;
  const participants = await Promise.all([candidateId, ...companions].map(async (agentId, index) => ({
    agentId,
    registration: owner && (ranked || index === 0) ? await accounts.register(owner.id, agentId) : null,
    queueId: ranked ? randomUUID() : null,
  })));
  const practice = ranked ? null : await store.createInvite(mode);
  process.env.ARENA_RANKED_ENABLED = ranked ? "1" : "0";
  if (progressive) {
    process.env.ARENA_PROGRESSIVE_DRAW = "1";
    process.env.ARENA_COMPETITION_PLAY = competition ? "1" : "0";
  }
  server = await startLocalServer(key);
  const runnerEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(ARENA_|DATABASE_URL|PG|AWS_|PULUMI_)/.test(name)));
  const agents = participants.map(({ agentId, registration, queueId }, index) => {
    const [executable, ...args] = index === 0 && candidate.length ? candidate : reference;
    const child = spawn(executable, args, {
      env: { ...runnerEnv, ARENA_URL: server!.base,
        ...(practice ? { ARENA_INVITE: practice.invite } : { ARENA_RANKED_MODE: mode, ARENA_QUEUE_ID: queueId! }),
        ARENA_AGENT_ID: agentId, ARENA_AGENT_VERSION: "check-v1",
        ...(registration ? { ARENA_AGENT_TOKEN: registration.token } : {}) },
      stdio: ["ignore", "ignore", "inherit"],
    });
    children.push(child);
    return new Promise<void>((done, failed) => {
      child.once("error", () => failed(new Error(agentId + " could not start.")));
      child.once("exit", (code) => {
        if (code === 0) done();
        else failed(new Error(agentId + " exited before completing the check."));
      });
    });
  });
  await Promise.race([
    Promise.all(agents),
    delay(full ? 1_800_000 : 300_000, undefined, { signal: lifetime.signal }).then(() => {
      throw new Error(full ? "The full-match check did not finish within thirty minutes."
        : "The quick-deal check did not finish within five minutes.");
    }),
  ]);
  let roomId: string | undefined = practice?.roomId;
  if (ranked) {
    const { rows } = await pool.query<{ room_id: string | null }>(`SELECT room_id FROM arena.ranked_queue WHERE id = ANY($1::uuid[])`,
      [participants.map(({ queueId }) => queueId)]);
    roomId = rows[0]?.room_id ?? undefined;
    if (!roomId || rows.length !== seats.length || rows.some(({ room_id }) => room_id !== roomId)) {
      throw new Error("The candidate and reference agents must queue into the same ranked room using their supplied queue IDs.");
    }
  }
  if (!roomId) throw new Error("The conformance room was not created.");
  const game = await store.exportMatch(roomId);
  const started = game.events[0]?.payload.state;
  if (progressive && (!game.ruleset?.endsWith("-v2") || started?.active?.draw?.drawn !== 1)) {
    throw new Error("The progressive draw did not start. Acknowledge ready with progressiveDraw: true.");
  }
  if (competition && started?.competitionRules !== true) {
    throw new Error("Competition rules did not start. Acknowledge ready with competitionPlay: true.");
  }
  const roster: { seat: number; agentId: string; agentVersion: string | null; registeredAgentId?: string }[] = game.events[0]?.payload.seats ?? [];
  const tested = roster.find(({ agentId }) => !companions.includes(agentId));
  if (roster.length !== seats.length || !tested) throw new Error("The seats did not join and acknowledge readiness.");
  const registration = participants[0].registration;
  if (registration && tested.registeredAgentId !== registration.id) throw new Error("The candidate must play with its registered agent token.");
  if (game.events.some((event) => event.kind === "timeout")) {
    throw new Error("An agent timed out. Every seat must finish the check without a takeover.");
  }
  const moves = game.events.filter((event) => event.kind === "played" && event.payload.actor === tested.seat).length;
  if (!moves) throw new Error("The candidate did not submit a recorded move.");
  if (ranked) {
    const entries = await rankedEntries(server.base);
    const ids = new Set(entries.map(({ registrationId, matches }) => matches === 1 ? registrationId : undefined));
    if (!participants.every(({ registration }) => ids.has(registration!.id))) throw new Error("The ranked result did not update each participant's rating.");
  }
  console.log(JSON.stringify({ passed: true, ...(ranked ? { ranked: true } : {}), ruleset: game.ruleset, agentId: tested.agentId,
    agentVersion: tested.agentVersion, moves, result: game.result }));
} finally {
  lifetime.abort();
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  try {
    await server?.stop();
  } finally {
    await pool.end();
  }
}

async function rankedEntries(url: string) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const response = await fetch(`${url}/v1/ranked/leaderboard?mode=${mode}`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("Could not read the ranked conformance leaderboard.");
    const { entries } = await response.json() as { entries: { registrationId: string; matches: number }[] };
    if (entries.length) return entries;
    await delay(100);
  }
  throw new Error("The ranked conformance match did not appear on the leaderboard.");
}
