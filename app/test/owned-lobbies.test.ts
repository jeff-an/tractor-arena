import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Accounts } from "../src/accounts.js";
import { makePool, transaction } from "../src/db.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
const origin = "https://arena.example.test";

test("hosts create private lobbies and set waiting-room rules before agents start", { skip: !testDb }, async () => {
  assert.equal(new URL(testDb!).hostname, "127.0.0.1");
  process.env.DATABASE_URL = testDb;
  const key = randomBytes(32);
  const pool = makePool();
  const accounts = new Accounts(pool);
  const requestId = randomUUID();
  let server = await startLocalServer(key, undefined, origin);

  async function call(path: string, { data, cookie, token, site = origin, status = 200 }:
    { data?: object; cookie?: string; token?: string; site?: string; status?: number } = {}) {
    const response = await fetch(server.base + path, {
      method: data ? "POST" : "GET",
      headers: { origin: site, ...(data ? { "content-type": "application/json" } : {}),
        ...(cookie ? { cookie } : {}), ...(token ? { authorization: "Bearer " + token } : {}) },
      body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(5000),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return { body };
  }

  try {
    async function accountCookie() {
      const subject = randomUUID();
      const token = await accounts.signIn({ subject, email: subject + "@example.test" });
      return "__Host-arena_session=" + token;
    }
    const cookie = await accountCookie();
    const other = await accountCookie();
    const root = "/v1/account/lobbies";
    await call(root, { data: { requestId }, status: 401 });
    await call(root, { cookie, data: { requestId }, site: "https://other.example.test", status: 403 });
    const { body: created } = await call(root, { cookie, data: { requestId, mode: "friends", games: 3 }, status: 201 });
    assert.equal(created.roomId, requestId);
    assert.equal(created.mode, "full");
    assert.equal(created.battle.games, 1);
    assert.equal(created.canEditRules, true);
    assert.equal(created.canEditFormat, true);
    const path = root + "/" + created.roomId;
    await call(path, { cookie: other, status: 404 });
    await call(path + "/rules", { cookie: other, data: { mode: "friends", games: 3 }, status: 404 });
    await call(root, { cookie: other, data: { requestId }, status: 404 });
    assert.deepEqual((await call(root, { cookie: other })).body.rooms, []);
    const { body: updated } = await call(path + "/rules", { cookie, data: { mode: "friends", games: 2 } });
    assert.equal(updated.capacity, 5);
    assert.equal(updated.battle.games, 2);
    assert.equal(updated.invite, created.invite);
    assert.deepEqual((await call(root, { cookie, data: { requestId }, status: 201 })).body, updated);
    const { body: shared } = await call("/v1/lobbies/invite", { token: created.invite });
    assert.equal(shared.battle.games, 2);
    assert.equal(shared.canEditRules, undefined);
    assert.equal(shared.invite, undefined);
    const { body: listing } = await call(root, { cookie });
    assert.deepEqual(listing.rooms, [{ roomId: created.roomId, status: "waiting", mode: "friends", games: 2 }]);

    const join = async (index: number) => (await call("/v1/rooms/join", {
      data: { invite: created.invite, joinId: randomUUID(), agentId: "owned-lobby-fixture-" + index },
    })).body.seatToken;
    const seats = [await join(0)];
    assert.equal((await call(path, { cookie })).body.canEditFormat, false);
    await call(path + "/rules", { cookie, data: { mode: "quick", games: 2 }, status: 409 });
    await call(path + "/rules", { cookie, data: { mode: "friends", games: 6 }, status: 400 });
    await call(path + "/rules", { cookie, data: { mode: "friends", games: 3 } });

    const previous = process.env.ARENA_TEST_PREVIOUS_SERVER;
    if (previous) {
      await server.stop();
      server = await startLocalServer(key, previous, origin);
      const listing = await fetch(server.base + root, { headers: { cookie }, signal: AbortSignal.timeout(5000) });
      if (listing.status === 200) {
        const { rooms } = await listing.json();
        assert.equal(rooms[0].roomId, created.roomId);
      } else assert.equal(listing.status, 404);
    }
    for (let index = 1; index < 5; index++) seats.push(await join(index));
    const seatPath = "/v1/rooms/" + created.roomId;
    const { body: waiting } = await call(seatPath + "/state", { token: seats[0] });
    assert.equal(waiting.battle.games, 3);
    await server.stop();
    server = await startLocalServer(key, undefined, origin);
    assert.equal((await call(path, { cookie })).body.canEditRules, false);
    await call(path + "/rules", { cookie, data: { mode: "friends", games: 4 }, status: 409 });
    for (const token of seats) await call(seatPath + "/ready", { token,
      data: { checkId: waiting.readyCheck.id, progressiveDraw: true, competitionPlay: true } });
    const { body: live } = await call(path, { cookie });
    assert.equal(live.status, "playing");
    assert.equal(live.invite, null);
    assert.equal(live.battle.games, 3);
    assert.equal(live.canEditRules, false);
    assert.equal(live.game.competitionRules, true);
    assert.equal((await call("/v1/lobbies")).body.rooms.length, 0);
  } finally {
    await server.stop();
    try {
      await transaction(pool, async client => {
        await client.query("DELETE FROM arena.match_events WHERE room_id = $1", [requestId]);
        await client.query("DELETE FROM arena.seats WHERE room_id = $1", [requestId]);
        await client.query("DELETE FROM arena.rooms WHERE id = $1", [requestId]);
      });
    } finally {
      await pool.end();
    }
  }
});
