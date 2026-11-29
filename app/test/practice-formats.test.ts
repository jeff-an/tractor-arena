import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Accounts } from "../src/accounts.js";
import { makePool } from "../src/db.js";
import { Practice } from "../src/practice.js";
import { houseAction } from "../src/room-state.js";
import type { RoomState } from "../src/room-state.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
const origin = "https://arena.example.test";

test("practice matchmaking selects all four formats and supports Finding Friends actions", { skip: !testDb, timeout: 45_000 }, async () => {
  assert.equal(new URL(testDb!).hostname, "127.0.0.1");
  process.env.DATABASE_URL = testDb;
  const key = randomBytes(32);
  const pool = makePool();
  const practice = new Practice(pool, key);
  const accounts = new Accounts(pool);
  const subject = randomUUID();
  const cookie = "__Host-arena_session=" + await accounts.signIn({ subject, email: subject + "@example.test" });
  const server = await startLocalServer(key, undefined, origin);
  const path = "/v1/account/practice";
  const signal = new AbortController().signal;
  let ownedId: string | undefined;

  async function call(endpoint: string, data?: object, status = 200) {
    const response = await fetch(server.base + endpoint, {
      method: data ? "POST" : "GET",
      headers: { cookie, origin, ...(data ? { "content-type": "application/json" } : {}) },
      body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(5000),
    });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  }

  try {
    assert.deepEqual((await call(path + "/formats")).formats, ["quick", "full", "friends", "friends-full"]);
    const { id: owner } = await (await fetch(server.base + "/v1/account", { headers: { cookie } })).json();
    for (const format of ["quick", "full", "friends-full"]) {
      const row = await call(path + "/start", { requestId: randomUUID(), format }, 201);
      assert.equal(row.format, format);
      assert.equal(row.game.phase, "declare");
      assert.equal(row.game.competitionRules, true);
      await practice.end(owner, row.id);
    }
    const { id } = await call(path + "/start", { requestId: randomUUID(), format: "friends" }, 201);
    ownedId = id;
    let declaration = false;
    let callFriend = false;
    for (let step = 0; step < 700; step++) {
      const view = await practice.view(owner, id);
      if (view.status === "finished") break;
      if (!view.canPlay) {
        await practice.step(false, signal);
        continue;
      }
      const { rows } = await pool.query<{ match: RoomState }>(
        "SELECT state->'match' AS match FROM arena.practice_games WHERE id = $1", [id]);
      const move = houseAction(rows[0].match);
      const submission = { ...move, turnVersion: view.version, submissionId: randomUUID() };
      const receipt = await call(path + "/" + id + "/moves", submission);
      if (view.game.phase === "declare" && !declaration) {
        assert.deepEqual(await call(path + "/" + id + "/moves", submission), receipt);
        declaration = true;
      }
      if (move.type === "call-friend") callFriend = true;
    }
    const end = await practice.view(owner, id);
    assert.equal(end.status, "finished");
    assert.ok("matchResult" in end.game && end.game.matchResult);
    assert.equal(end.game.handSizes?.length, 5);
    assert.ok(declaration);
    // The dealer can be seat zero or a bot.
    assert.ok(callFriend || ("friend" in end.game && end.game.friend));
    const stored = await pool.query("SELECT bot_ready, claim_until FROM arena.practice_games WHERE id = $1", [id]);
    assert.deepEqual(stored.rows[0], { bot_ready: false, claim_until: null });
  } finally {
    if (ownedId) {
      await pool.query("UPDATE arena.practice_games SET canceled = true WHERE id = $1", [ownedId]);
    }
    await server.stop();
    await pool.end();
  }
});
