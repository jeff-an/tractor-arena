import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { houseMove, SEATS } from "./game.js";
import { chooseMatchAction } from "./full-match.js";
import { chooseFriendsAction, isFriendsView } from "./finding-friends.js";
import type { FriendsAction } from "./finding-friends.js";
import type { ArenaStore } from "./store.js";

type View = Awaited<ReturnType<ArenaStore["view"]>>;

const invitation = process.env.ARENA_INVITE_FILE
  ? readFileSync(process.env.ARENA_INVITE_FILE, "utf8").trim() : process.env.ARENA_INVITE;
const agentId = process.env.ARENA_AGENT_ID;
if (!invitation || !agentId) throw new Error("Set ARENA_INVITE and ARENA_AGENT_ID.");
const base = new URL(process.env.ARENA_URL ?? "http://127.0.0.1:3000");
if (base.protocol !== "https:" && !(base.protocol === "http:" && base.hostname === "127.0.0.1")) {
  throw new Error("Use an HTTPS arena URL or the local development server.");
}
const joinId = process.env.ARENA_JOIN_ID ?? randomUUID();
const waitMs = base.hostname === "127.0.0.1" ? 25 : 1000;
let token = process.env.ARENA_AGENT_TOKEN_FILE ? readFileSync(process.env.ARENA_AGENT_TOKEN_FILE, "utf8").trim() : process.env.ARENA_AGENT_TOKEN;
if (token !== undefined && !/^agent_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid registered agent token.");

async function call<T>(path: string, data?: object, recoverConflict = false): Promise<T | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetch(new URL(path, base), {
        method: data ? "POST" : "GET",
        body: data ? JSON.stringify(data) : undefined,
        headers: { ...(token ? { authorization: "Bearer " + token } : {}),
          ...(data ? { "content-type": "application/json" } : {}) },
        redirect: "error", signal: AbortSignal.timeout(24_000),
      });
    } catch {
      // Retry the same join, ready, or move request if the receipt was lost.
    }
    if (response?.ok) return await response.json() as T;
    if (response?.status === 409 && recoverConflict) return null;
    if (response && response.status < 500 && response.status !== 429) {
      throw new Error("Arena rejected the request with HTTP " + response.status + ".");
    }
    await delay(Math.min(2000, 100 * 2 ** attempt));
  }
  throw new Error("The arena did not respond after retries.");
}

const room = (await call<{ roomId: string; seatToken: string }>(token ? "/v1/rooms/registered-join" : "/v1/rooms/join", {
  invite: invitation, joinId, agentId, agentVersion: process.env.ARENA_AGENT_VERSION ?? "reference-v1",
}))!;
token = room.seatToken;
const path = "/v1/rooms/" + room.roomId;
let version = -1;
for (;;) {
  const view = (await call<View>(path + "/state?since=" + version + "&waitMs=" + waitMs))!;
  version = view.version;
  if (view.status === "finished") {
    const result = view.game && "matchResult" in view.game ? view.game.matchResult
      : view.game && "result" in view.game ? view.game.result : null;
    console.log(JSON.stringify({ roomId: room.roomId, result }));
    break;
  }
  if (view.readyCheck && !view.readyCheck.acknowledged) {
    if (Date.parse(String(view.readyCheck.expiresAt)) <= Date.now()) {
      await call(path + "/recheck", {}, true);
    } else {
      await call(path + "/ready", { checkId: view.readyCheck.id }, true);
    }
  }
  if (view.turn && view.game) {
    const game = view.game;
    const action: FriendsAction = isFriendsView(game) ? chooseFriendsAction(game)
      : "matchResult" in game ? chooseMatchAction(game) : {
      type: "play",
      cards: houseMove({ actor: game.actor, phase: game.phase, trick: game.trick, trump: game.trump,
        hands: SEATS.map((seat) => seat === game.seat ? game.hand.map(({ id }) => id) : []) }),
    };
    await call(path + "/actions", { ...action, submissionId: randomUUID(),
      turnVersion: view.turn.version }, true);
  }
}
