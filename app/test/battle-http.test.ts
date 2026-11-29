import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { battleSetupToken } from "../src/capabilities.js";
import { makePool } from "../src/db.js";
import { chooseFriendsAction, isFriendsView } from "../src/finding-friends.js";
import type { FriendsAction } from "../src/finding-friends.js";
import { chooseMatchAction } from "../src/full-match.js";
import { MatchMaintenance } from "../src/maintenance.js";
import { MaintenanceJournal } from "../src/maintenance-journal.js";
import { roomCache } from "../src/redis-cache.js";
import type { Action } from "../src/room-state.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
type View = Awaited<ReturnType<ArenaStore["view"]>>;
type Watch = Awaited<ReturnType<ArenaStore["watch"]>>;
type Replay = Awaited<ReturnType<ArenaStore["replay"]>>;
type Invite = Awaited<ReturnType<ArenaStore["createBattle"]>>;
type Join = { seatToken: string; watchUrl: string };

for (const mode of ["full", "friends"] as const) {
  test("private battle runs two games with the same seats in " + mode, { skip: !testDb, timeout: 480_000 }, async () => {
    assert.equal(new URL(testDb!).hostname, "127.0.0.1");
    process.env.DATABASE_URL = testDb;
    const key = randomBytes(32);
    const pool = makePool();
    const store = new ArenaStore(pool, key);
    const cache = roomCache();
    const maintenance = cache && new MatchMaintenance(pool, new MaintenanceJournal(cache));
    let server = await startLocalServer(key);
    let journalOpen = false;
    async function call<T>(path: string, token?: string, data?: object, status = 200): Promise<T> {
      const response = await fetch(server.base + path, {
        method: data ? "POST" : "GET", signal: AbortSignal.timeout(6000),
        headers: { ...(token && { authorization: "Bearer " + token }), ...(data && { "content-type": "application/json" }) },
        body: data && JSON.stringify(data),
      });
      const body = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      return body;
    }

    try {
      const endpoint = "/v1/lobbies/private";
      const configuration = { mode, games: 2 };
      const setup = battleSetupToken(key, randomUUID(), Date.now() + 30_000);
      await call(endpoint, undefined, configuration, 403);
      await call(endpoint, battleSetupToken(key, randomUUID(), Date.now() - 1), configuration, 403);
      await call(endpoint, setup, { mode, games: 6 }, 400);
      const room = await call<Invite>(endpoint, setup, { ...configuration, ignoredField: true });
      assert.match(room.invite, /^battle_/);
      assert.deepEqual(await call(endpoint, setup, configuration), room);
      await call(endpoint, setup, { mode, games: 3 }, 409);
      await call(endpoint, room.invite, configuration, 403);
      const lobby = await call<{ battle: View["battle"] }>("/v1/lobbies/invite", room.invite);
      assert.equal(lobby.battle?.games, 2);
      const joined: Join[] = [];
      const size = mode === "full" ? 4 : 5;
      for (let slot = 0; slot < size; slot++) {
        joined.push(await call<Join>("/v1/rooms/join", undefined,
          { invite: room.invite, agentId: "local-battle-" + slot, joinId: randomUUID() }));
      }
      const path = "/v1/rooms/" + room.roomId;
      const view = (token: string) => call<View>(path + "/state", token);
      const watching = joined[0].watchUrl;
      const checkId = (await view(joined[0].seatToken)).readyCheck!.id;
      await call(path + "/ready", joined[0].seatToken, { checkId }, 409);
      for (const { seatToken } of joined) {
        await call(path + "/ready", seatToken, { checkId, progressiveDraw: true, competitionPlay: true });
      }
      const bySeat = new Map<number, string>();
      for (const { seatToken } of joined) {
        const state = await view(seatToken);
        assert.ok(state.game && "draw" in state.game && state.game.competitionRules);
        bySeat.set(state.game.seat, seatToken);
      }
      assert.equal(bySeat.size, size);
      let visible = await call<Watch>(watching);
      const initialRoster = visible.roster.map(member => member.seat);
      let moves = 0;
      let crossed = false;
      let usedChip = false;
      while (visible.status === "playing") {
        assert.ok(visible.game && moves++ < 18_000);
        const token = bySeat.get(visible.game.actor)!;
        const state = await view(token);
        assert.ok(state.game && "matchResult" in state.game && state.turn);
        const action: FriendsAction | { type: "extend" } = !usedChip && visible.battle?.currentGame === 1 && state.turn.canExtend
          ? { type: "extend" }
          : isFriendsView(state.game) ? chooseFriendsAction(state.game) : chooseMatchAction(state.game);
        usedChip ||= action.type === "extend";
        if (maintenance && mode === "friends" && state.game.phase === "play" &&
            state.game.hand.length === 1 && !journalOpen && !crossed) {
          await cache!.waitReady();
          await maintenance.start();
          journalOpen = true;
        }
        const submission: Action = { ...action, submissionId: randomUUID(), turnVersion: state.turn.version };
        const receipt: { version: number } = await call<{ version: number }>(path + "/actions", token, submission);
        visible = await call<Watch>(watching);
        assert.equal(visible.version, receipt.version);
        if (!crossed && visible.battle?.currentGame === 2) {
          assert.equal(visible.status, "playing");
          assert.equal(visible.battle.completed.length, 1);
          assert.deepEqual(visible.roster.map(member => member.seat), initialRoster);
          assert.ok(visible.game && "draw" in visible.game && visible.game.draw?.drawn === 1);
          if (mode === "full") {
            const result = visible.battle.completed[0].result;
            assert.ok("placements" in result && result.placements.some(p => p.place === 1 && p.level === "Joker"));
          }
          for (const { seatToken } of joined) assert.equal((await view(seatToken)).chips, mode === "full" ? 3 : 1);
          await server.stop();
          if (process.env.ARENA_TEST_PREVIOUS_SERVER && mode === "friends") {
            server = await startLocalServer(key, process.env.ARENA_TEST_PREVIOUS_SERVER);
            const state = await fetch(server.base + path + "/state", {
              headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(6000),
            });
            if (state.status === 200) {
              const previous = await state.json() as View;
              assert.deepEqual(previous.battle, visible.battle);
              assert.equal(previous.version, receipt.version);
              assert.deepEqual(await call(path + "/actions", token, submission), receipt);
            } else {
              assert.equal(state.status, 401);
              await call(endpoint, setup, configuration, 404);
              if (journalOpen) await call("/readyz", undefined, undefined, 503);
              const previous = await pool.query("SELECT status, version FROM arena.rooms WHERE id = $1", [room.roomId]);
              if (!journalOpen) {
                await pool.query("UPDATE arena.rooms SET turn_deadline = clock_timestamp() - interval '1 second' WHERE id = $1", [room.roomId]);
              }
              await delay(650);
              assert.deepEqual((await pool.query("SELECT status, version FROM arena.rooms WHERE id = $1", [room.roomId])).rows,
                previous.rows);
              if (!journalOpen) {
                await pool.query("UPDATE arena.rooms SET turn_deadline = clock_timestamp() + interval '15 seconds' WHERE id = $1", [room.roomId]);
              }
            }
            await server.stop();
          }
          server = await startLocalServer(key);
          assert.deepEqual(await call(path + "/actions", token, submission), receipt);
          if (journalOpen) {
            const replayed = await maintenance!.replay();
            assert.ok(replayed.turns > 0);
            journalOpen = false;
            assert.deepEqual(await call(path + "/actions", token, submission), receipt);
          }
          crossed = true;
        }
      }
      assert.ok(crossed && usedChip);
      assert.equal(visible.status, "finished");
      assert.equal(visible.battle?.completed.length, 2);
      assert.equal(visible.battle!.victories.reduce((a, b) => a + b), visible.battle!.completed.reduce((sum, game) => sum + game.winners.length, 0));
      assert.deepEqual(visible.battle!.winningSeats, [...bySeat.keys()].sort((a, b) => a - b)
        .filter(seat => visible.battle!.victories[seat] === Math.max(...visible.battle!.victories)));
      const replay = new URL(watching.replace("/watch?", "/replay?"), server.base);
      const exportMatch = await store.exportMatch(room.roomId);
      const boundary = exportMatch.events.find(({ payload }) => payload.completedGame).version;
      replay.searchParams.set("after", String(boundary - 1));
      replay.searchParams.set("limit", "2");
      const page = await call<Replay>(replay.pathname + replay.search);
      assert.deepEqual(page.battle, visible.battle);
      assert.deepEqual(page.events[0].completedGame, visible.battle!.completed[0].result);
      assert.equal(page.events[0].nextGame, 2);
      assert.ok(!JSON.stringify(page).includes('"hands"'));
      assert.ok(!JSON.stringify(page).includes('"seed"'));
      let foundBoundary = false;
      let foundFinal = false;
      for await (const record of store.exportDecisions(room.roomId)) {
        if (record.kind === "game-result") {
          assert.equal(record.gameNumber, 1);
          assert.deepEqual(record.result, visible.battle!.completed[0].result);
          foundBoundary = true;
        } else if (record.kind === "result") {
          assert.deepEqual(record.battle, visible.battle);
          foundFinal = true;
        }
      }
      assert.ok(foundBoundary && foundFinal);
    } finally {
      if (journalOpen) await maintenance?.replay();
      await server.stop();
      cache?.close();
      await pool.end();
    }
  });
}
