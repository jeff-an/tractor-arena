import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { makePool } from "../src/db.js";
import { advanceDraw, beginDraw, DRAW_MS, drawnHand } from "../src/draw.js";
import { applyFriendsAction, chooseFriendsAction, friendsSeatView, isFriendsView, newFriendsMatch } from "../src/finding-friends.js";
import { applyMatchAction, chooseMatchAction, matchSeatView, newFullMatch, newQuickDraw } from "../src/full-match.js";
import type { Declaration } from "../src/full-match.js";
import { SEATS } from "../src/game.js";
import type { Seat } from "../src/game.js";
import { planTimeout } from "../src/room-state.js";
import type { RoomSnapshot } from "../src/room-state.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

test("progressive draws expose one card at a time and allow only legal bids on drawn cards", () => {
  const firstCards = [0, 13, 1, 2, 54, 67];
  const deck = [...firstCards, ...Array.from({ length: 108 }, (_, id) => id).filter(id => !firstCards.includes(id))];
  const round: Declaration<Seat> = { phase: "declare", seed: "fixture", deck, level: "2", dealer: 0,
    actor: 0, attempts: 0, remaining: 4, bid: null };
  const start = beginDraw(round, 0);
  assert.deepEqual(drawnHand(start, 0, SEATS), [0]);
  assert.deepEqual(drawnHand(start, 1, SEATS), []);
  assert.throws(() => advanceDraw(start, SEATS, { type: "declare", cards: [0, 54] }), /drawn level card/);
  const opened = advanceDraw(start, SEATS, { type: "declare", cards: [0] }, { elapsedMs: 1111 });
  assert.deepEqual(opened.draw.decisions[0], { seat: 0, drawn: 1, action: "declare", cards: [0], elapsedMs: 1111 });
  assert.deepEqual(drawnHand(opened, 1, SEATS), [13]);
  assert.throws(() => advanceDraw(opened, SEATS, { type: "declare", cards: [13, 67] }), /drawn level card/);
  const later = [1, 2, 3].reduce(state => advanceDraw(state, SEATS, { type: "pass" }), opened);
  assert.deepEqual(drawnHand(later, 0, SEATS), [0, 54]);
  assert.throws(() => advanceDraw(later, SEATS, { type: "declare", cards: [54, 54] }), /drawn level card/);
  assert.deepEqual(advanceDraw(later, SEATS, { type: "declare", cards: [0, 54] }).bid?.cards, [0, 54]);
  const paused = advanceDraw(later, SEATS, { type: "pass" });
  assert.deepEqual(advanceDraw(paused, SEATS, { type: "declare", cards: [13, 67] }).bid?.cards, [13, 67]);
});

test("drawn hands carry into play and the versioned four-player formats reach their intended finish", () => {
  for (const start of [newQuickDraw("draw-quick-fixture"), newFullMatch("draw-full-fixture", true)]) {
    let match = start;
    let turns = 0;
    while (!match.result) {
      assert.ok(++turns < 25_000);
      const { actor } = match.active;
      const view = matchSeatView(match, actor);
      const next = applyMatchAction(match, actor, chooseMatchAction(view)).match;
      if (match.active.phase === "declare" && next.active.phase === "bury") {
        const drawn = SEATS.flatMap(seat => drawnHand(match.active as Declaration, seat, SEATS));
        assert.equal(new Set(drawn).size, 100);
        assert.equal(new Set(next.active.hands.flat()).size, 108);
        const hands = next.active.hands;
        for (const seat of SEATS) assert.deepEqual(hands[seat].slice(0, 25), drawnHand(match.active as Declaration, seat, SEATS));
      }
      match = next;
    }
    assert.equal(match.deals.length === 1, start.ruleset.includes("quick"));
    if (start.ruleset.includes("full")) assert.equal(match.deals.at(-1)?.trump.level, "Joker");
  }
  let friends = newFriendsMatch(true, "friends-draw-full-fixture", true);
  let actions = 0;
  while (!friends.result) {
    assert.ok(++actions < 25_000);
    const { actor } = friends.active;
    friends = applyFriendsAction(friends, actor, chooseFriendsAction(friendsSeatView(friends, actor))).match;
  }
  assert.equal(friends.deals.at(-1)?.trump.level, "Joker");
});

test("four expired draw choices give a disconnected seat to the house", () => {
  const start = newQuickDraw("timeout-fixture");
  const turn = start.active;
  assert.ok(turn.phase === "declare" && turn.draw);
  const now = new Date(2026, 10, 29);
  const room: RoomSnapshot = { id: randomUUID(), status: "playing", version: 7, game: { ...start,
    active: { ...turn, draw: { ...turn.draw, drawn: 13, decisions: [1, 5, 9].map(drawn => ({
      seat: turn.actor, action: "pass", drawn, elapsedMs: DRAW_MS, timedOut: true,
    })) } } }, invite_expires_at: now, ready_id: null, ready_deadline: null, turn_deadline: now, extended: false,
    seats: SEATS.map(seat => ({ slot: seat, game_seat: seat, agent_id: "local-draw-test-" + seat,
      agent_version: null, ready_id: null, token_hash: "", join_id_hash: "", chips: 1, forfeited: false })) };
  const expired = planTimeout(room, now);
  assert.equal(expired?.changedSeat?.game_seat, turn.actor);
  assert.equal(expired?.changedSeat?.forfeited, true);
  assert.deepEqual(expired?.payload.drawTiming, { elapsedMs: DRAW_MS, timedOut: true, forfeited: true });
});

const database = process.env.ARENA_TEST_DATABASE_URL;
type View = Awaited<ReturnType<ArenaStore["view"]>>;
type Join = { seatToken: string; watchUrl: string };

test("draw capability negotiations preserve old invitations and public draw timing across a restart", {
  skip: !database, timeout: 45_000,
}, async () => {
  assert.equal(new URL(database!).hostname, "127.0.0.1");
  process.env.DATABASE_URL = database;
  process.env.ARENA_PROGRESSIVE_DRAW = "1";
  process.env.ARENA_COMPETITION_PLAY = "1";
  const key = randomBytes(32);
  const pool = makePool();
  const store = new ArenaStore(pool, key);
  const fixtures: string[] = [];
  let server = await startLocalServer(key);
  let old: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  async function call<T>(base: string, path: string, token?: string, data?: object, status = 200): Promise<T> {
    const response = await fetch(base + path, { method: data ? "POST" : "GET", signal: AbortSignal.timeout(5000),
      headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(data ? { "content-type": "application/json" } : {}) },
      body: data ? JSON.stringify(data) : undefined });
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload as T;
  }
  async function start(mixed = false, mode: "quick" | "friends" = "friends", competitionPlay = false) {
    const room = await store.createInvite(mode);
    fixtures.push(room.roomId);
    const path = "/v1/rooms/" + room.roomId;
    const joins: Join[] = [];
    for (let seat = 0; seat < (mode === "friends" ? 5 : 4); seat++) joins.push(await call<Join>(server.base,
      "/v1/rooms/join", undefined, { invite: room.invite, joinId: randomUUID(), agentId: "draw-test-" + seat }));
    const view = (i: number) => call<View>(server.base, path + "/state", joins[i].seatToken);
    const checkId = (await view(0)).readyCheck!.id;
    for (const [i, join] of joins.entries()) await call(server.base, path + "/ready", join.seatToken,
      !mixed || i !== 0 ? { checkId, progressiveDraw: true, competitionPlay } : { checkId });
    return { path, room, joins, view };
  }
  const closeFixture = (id: string) => pool.query(`UPDATE arena.rooms SET status = 'closed', ready_id = NULL,
    ready_deadline = NULL, turn_deadline = NULL, game = NULL WHERE id = $1 AND status !~ '(^|-)finished$'`, [id]);

  try {
    const previous = process.env.ARENA_TEST_PREVIOUS_SERVER;
    if (previous) {
      old = await startLocalServer(key, previous);
      // The old handlers ignore the new ready field. Its existing invite can be used on the new release.
      const oldRoom = await store.createInvite("friends");
      fixtures.push(oldRoom.roomId);
      const oldPath = "/v1/rooms/" + oldRoom.roomId;
      const joins: Join[] = [];
      for (let i = 0; i < 5; i++) joins.push(await call<Join>(old.base, "/v1/rooms/join", undefined,
        { invite: oldRoom.invite, joinId: randomUUID(), agentId: "old-draw-test-" + i }));
      const checkId = (await call<View>(old.base, oldPath + "/state", joins[0].seatToken)).readyCheck!.id;
      await call(old.base, oldPath + "/ready", joins[0].seatToken, { checkId, progressiveDraw: true, competitionPlay: true });
      for (const join of joins.slice(1)) await call(server.base, oldPath + "/ready", join.seatToken,
        { checkId, progressiveDraw: true, competitionPlay: true });
      const legacy = await call<View>(old.base, oldPath + "/state", joins[0].seatToken);
      assert.ok(legacy.game && ["tractor-5p-friends-quick-v1", "tractor-5p-friends-quick-v2"].includes(legacy.game.ruleset));
      assert.ok(!("competitionRules" in legacy.game));
      await closeFixture(oldRoom.roomId);
      await old.stop();
    }
    const mixed = await start(true);
    assert.equal((await mixed.view(0)).game?.ruleset, "tractor-5p-friends-quick-v1");
    await closeFixture(mixed.room.roomId);

    const room = await start();
    const views = await Promise.all(room.joins.map((_, i) => room.view(i)));
    assert.ok(views.every(({ game }) => game?.ruleset === "tractor-5p-friends-quick-v2"));
    assert.equal(views.reduce((n, { game }) => n + game!.hand.length, 0), 1);
    const first = views.findIndex(view => view.turn);
    const turn = views[first].turn!;
    assert.equal(turn.canExtend, false);
    assert.ok(views.every(({ game }) => Date.parse(String(game!.drawClock!.deadline)) -
      Date.parse(String(game!.drawClock!.startedAt)) === DRAW_MS));
    const watched = await call<{game: Record<string, unknown>}>(server.base, room.joins[0].watchUrl);
    assert.ok(!("deck" in watched.game) && !("hand" in watched.game));

    await call(server.base, room.path + "/actions", room.joins[first].seatToken,
      { type: "pass", turnVersion: turn.version, submissionId: randomUUID() });
    await server.stop();
    server = await startLocalServer(key);
    const states = await Promise.all(room.joins.map((_, i) => room.view(i)));
    for (const state of states) {
      assert.ok(state.game?.phase === "declare" && state.game.draw);
      assert.equal(state.game.draw.drawn, 2);
      assert.equal(state.game.draw.decisions[0].action, "pass");
      assert.ok(state.game.draw.decisions[0].elapsedMs >= 0 && state.game.draw.decisions[0].elapsedMs < DRAW_MS);
    }
    const second = states.findIndex(view => view.turn);
    await pool.query("UPDATE arena.rooms SET turn_deadline = clock_timestamp() - interval '1 millisecond' WHERE id = $1",
      [room.room.roomId]);
    let next = await room.view(0);
    for (let attempt = 0; attempt < 30 && next.game?.phase === "declare" && next.game.draw?.drawn === 2; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      next = await room.view(0);
    }
    assert.ok(next.game?.phase === "declare" && next.game.draw);
    assert.deepEqual(next.game.draw.decisions[1], { seat: states[second].game!.seat, drawn: 2, elapsedMs: DRAW_MS, action: "pass", timedOut: true });
    assert.equal((await room.view(second)).forfeited, false);

    for (let action = 0; action < 250; action++) {
      const state = await room.view(0);
      if (state.status === "finished") break;
      const index = state.roster.find(member => member.seat === state.game?.actor)!.slot;
      const acting = await room.view(index);
      assert.ok(acting.turn && acting.game && isFriendsView(acting.game));
      await call(server.base, room.path + "/actions", room.joins[index].seatToken,
        { ...chooseFriendsAction(acting.game), turnVersion: acting.turn.version, submissionId: randomUUID() });
    }
    assert.equal((await room.view(0)).status, "finished");
    const activity = await store.exportMatch(room.room.roomId);
    assert.equal(activity.ruleset, "tractor-5p-friends-quick-v2");
    assert.ok(activity.events.some(event => event.kind === "timeout" && event.payload.drawTiming?.elapsedMs === DRAW_MS));
    let timedOutDraw = false;
    for await (const item of store.exportDecisions(room.room.roomId)) {
      if (item.kind === "decision" && item.drawTiming?.timedOut) {
        timedOutDraw = true;
        assert.equal(item.observation.turn?.canExtend, false);
        assert.equal(item.observation.forfeited, false);
      }
    }
    assert.ok(timedOutDraw);

    const four = await start(false, "quick", true);
    const firstFour = await four.view(0);
    assert.equal(firstFour.game?.ruleset, "tractor-4p-quick-v2");
    assert.ok(firstFour.game?.phase === "declare" && firstFour.game.draw?.drawn === 1 &&
      "competitionRules" in firstFour.game && firstFour.game.competitionRules);
    await closeFixture(four.room.roomId);
  } finally {
    await old?.stop();
    await server.stop();
    for (const id of fixtures) await closeFixture(id);
    await pool.end();
  }
});
