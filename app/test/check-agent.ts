import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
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
const registered = argumentsForRunner[0] === "--registered";
if (registered) argumentsForRunner.shift();
const flag = argumentsForRunner[0];
const mode = flag === "--full" ? "full" : flag === "--friends" ? "friends" : flag === "--friends-full" ? "friends-full" : "quick";
const full = mode.endsWith("full");
const candidate = argumentsForRunner.slice(mode === "quick" ? 0 : 1);
const seats = tableSeats(mode);
const companions = seats.slice(1).map((i) => "arena-check-companion-" + i);
const children: ChildProcess[] = [];
let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
const lifetime = new AbortController();

try {
  const candidateId = "arena-check-candidate";
  const accounts = new Accounts(pool);
  const owner = registered ? await accounts.owner(await accounts.signIn({ subject: "local-conformance", email: "check@example.test" })) : null;
  const registration = owner ? await accounts.register(owner.id, candidateId) : null;
  const { invite, roomId } = await store.createInvite(mode);
  server = await startLocalServer(key);
  const runnerEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(ARENA_|DATABASE_URL|PG|AWS_|PULUMI_)/.test(name)));
  const agents = [candidateId, ...companions].map((agentId, index) => {
    const [executable, ...args] = index === 0 && candidate.length ? candidate : reference;
    const child = spawn(executable, args, {
      env: { ...runnerEnv, ARENA_URL: server!.base, ARENA_INVITE: invite,
        ARENA_AGENT_ID: agentId, ARENA_AGENT_VERSION: "check-v1",
        ...(index === 0 && registration ? { ARENA_AGENT_TOKEN: registration.token } : {}) },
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
  const game = await store.exportMatch(roomId);
  const roster: { seat: number; agentId: string; agentVersion: string | null; registeredAgentId?: string }[] = game.events[0]?.payload.seats ?? [];
  const tested = roster.find(({ agentId }) => !companions.includes(agentId));
  if (roster.length !== seats.length || !tested) throw new Error("The seats did not join and acknowledge readiness.");
  if (registration && tested.registeredAgentId !== registration.id) throw new Error("The candidate must use the registered join endpoint.");
  if (game.events.some((event) => event.kind === "timeout")) {
    throw new Error("An agent timed out. Every seat must finish the check without a takeover.");
  }
  const moves = game.events.filter((event) => event.kind === "played" && event.payload.actor === tested.seat).length;
  if (!moves) throw new Error("The candidate did not submit a recorded move.");
  console.log(JSON.stringify({ passed: true, ruleset: game.ruleset, agentId: tested.agentId,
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
