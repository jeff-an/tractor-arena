import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { makePool } from "../src/db.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;

test("browser views preserve private invitations and the old watch response", { skip: !testDb }, async () => {
  assert.equal(new URL(testDb!).hostname, "127.0.0.1");
  process.env.DATABASE_URL = testDb;
  const key = randomBytes(32);
  const pool = makePool();
  const store = new ArenaStore(pool, key);
  const room = await store.createInvite("friends-full");
  const other = await store.createInvite();
  const server = await startLocalServer(key);
  const call = (path: string, token?: string, status = 200, data?: object) => fetch(server.base + path, {
    method: data ? "POST" : "GET", signal: AbortSignal.timeout(4000),
    headers: { ...(token && { authorization: "Bearer " + token }), ...(data && { "content-type": "application/json" }) },
    body: data ? JSON.stringify(data) : undefined,
  }).then(async response => {
    assert.equal(response.status, status, path);
    return response.json();
  });

  try {
    assert.deepEqual(await call("/"), { service: "Tractor Arena", api: "v1" });
    for (const path of ["/", "/leaderboard", "/lobbies", "/lobby/" + room.roomId, "/account", "/methodology"]) {
      const html = await fetch(server.base + path, { headers: { accept: "text/html" } });
      assert.equal(html.status, 200);
      assert.match(html.headers.get("content-type")!, /text\/html/);
      assert.match(html.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
      assert.equal(html.headers.get("referrer-policy"), "no-referrer");
      const document = await html.text();
      assert.match(document, /\/arena-assets\/arena.js/);
      assert.match(document, /<html[^>]*data-theme="dark"/);
      assert.match(document, /\/arena-assets\/theme.js/);
      assert.match(document, /<footer[^>]*>[\s\S]*<fieldset class="theme-picker" aria-label="Color theme" hidden>/);
      assert.deepEqual([...document.matchAll(/type="radio" name="theme" value="(\w+)"/g)].map(match => match[1]),
        ["system", "light", "dark"]);
      assert.match(document, /value="dark" aria-label="Dark" checked/);
    }
    for (const path of ["/arena-assets/arena.js", "/arena-assets/arena.css", "/arena-assets/theme.js",
      "/arena-assets/leaderboard.js", "/arena-assets/methodology.js", "/favicon.svg"]) {
      const asset = await fetch(server.base + path);
      assert.equal(asset.status, 200);
      assert.ok((await asset.text()).length > 0);
    }
    for (const name of ["geist-latin.woff2", "newsreader-latin.woff2", "instrument-serif-italic-latin.woff2"]) {
      const font = await fetch(server.base + "/arena-assets/" + name);
      assert.equal(font.status, 200);
      assert.equal(font.headers.get("content-type"), "font/woff2");
      assert.equal(Buffer.from(await font.arrayBuffer()).subarray(0, 4).toString("ascii"), "wOF2");
    }
    await call("/arena-assets/%2e%2e%2f.env", undefined, 404);
    assert.deepEqual(await call("/v1/models/leaderboard?mode=quick"),
      { mode: "quick", rounds: 0, entries: [], history: [] });
    assert.deepEqual(await call("/v1/models/leaderboard?mode=friends-full"),
      { mode: "friends-full", rounds: 0, entries: [], history: [] });
    assert.deepEqual(await call("/v1/models/standings?mode=quick"),
      { mode: "quick", rounds: 0, entries: [], history: [], requestedReasoningEffort: null, measurements: [] });
    assert.deepEqual(await call("/v1/models/standings?mode=quick&variants=1"),
      { mode: "quick", rounds: 0, entries: [], history: [], requestedReasoningEffort: null, measurements: [], reasoningEfforts: {} });
    if (process.env.ARENA_TEST_PREVIOUS_SERVER) {
      const previous = await startLocalServer(key, process.env.ARENA_TEST_PREVIOUS_SERVER);
      try {
        const response = await fetch(previous.base + "/v1/models/standings?mode=quick&time=turn&variants=1",
          { signal: AbortSignal.timeout(4000) });
        assert.equal(response.status, 200);
        const { reasoningEfforts, ...board } = await response.json();
        if (reasoningEfforts !== undefined) assert.deepEqual(reasoningEfforts, {});
        assert.deepEqual(board,
          { mode: "quick", rounds: 0, entries: [], history: [], requestedReasoningEffort: null, measurements: [] });
      } finally {
        await previous.stop();
      }
    }
    await assert.rejects(pool.query("SELECT record FROM arena.model_benchmarks"), { code: "42501" });
    const shared = await call("/v1/lobbies/invite", room.invite);
    assert.equal(shared.roomId, room.roomId);
    assert.equal(shared.capacity, 5);
    assert.equal(shared.mode, "friends-full");
    assert.equal(shared.status, "waiting");
    assert.equal(shared.ranked, false);
    assert.ok(!JSON.stringify(shared).includes(room.invite));
    await call("/v1/lobbies/invite", shared.watchToken, 404);
    await call("/v1/lobbies/" + room.roomId, room.invite, 404);
    await call("/v1/lobbies/" + other.roomId, shared.watchToken, 404);
    await call("/v1/lobbies/" + room.roomId, undefined, 401);
    const rooms = await call("/v1/lobbies");
    assert.ok(!rooms.rooms.some(({ roomId }: { roomId: string }) => roomId === room.roomId));

    const joined = await call("/v1/rooms/join", undefined, 200, { invite: room.invite, joinId: randomUUID(), agentId: "lobby-local" });
    assert.deepEqual(Object.keys(joined).sort(), ["roomId", "seatToken", "watchUrl"]);
    const oldWatch = await call(joined.watchUrl);
    assert.deepEqual(Object.keys(oldWatch).sort(), ["game", "roomId", "roster", "status", "version"]);
    const watched = await call("/v1/lobbies/" + room.roomId, shared.watchToken);
    assert.equal(watched.roster[0].agentId, "lobby-local");
    assert.equal(watched.watchToken, undefined);
    assert.equal(watched.inviteExpiresAt, undefined);
    assert.ok(!JSON.stringify(watched).includes(joined.seatToken));
    assert.ok(await store.revokeInvite(room.roomId));
    await call("/v1/lobbies/invite", room.invite, 404);
    await call("/v1/lobbies/" + room.roomId, shared.watchToken, 404);
  } finally {
    await server.stop();
    await pool.end();
  }
});
