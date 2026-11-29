import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { houseMove, SEATS } from "./game.js";
import { chooseMatchAction } from "./full-match.js";
import { chooseFriendsAction, isFriendsView } from "./finding-friends.js";
import type { FriendsAction } from "./finding-friends.js";
import { UUID } from "./http.js";
import { ModelAgent } from "./model-agent.js";
import { READY_MS, ROOM_MODES } from "./room-state.js";
import type { gameSeatView } from "./room-state.js";

type View = {
  version: number;
  status: "waiting" | "playing" | "finished" | "closed";
  game: ReturnType<typeof gameSeatView> | null;
  readyCheck: { id: string; expiresAt: string; acknowledged: boolean } | null;
  turn: { version: number; deadline: string } | null;
  battle?: { currentGame: number };
};
type Seat = { roomId: string; seatToken: string };
type Ticket = { mode: string } & ({ status: "matched" } & Seat | { status: "queued" | "closed" | "expired" | "canceled" });

const mode = process.env.ARENA_RANKED_MODE;
const invitation = process.env.ARENA_INVITE_FILE
  ? readFileSync(process.env.ARENA_INVITE_FILE, "utf8").trim() : process.env.ARENA_INVITE;
const agentId = process.env.ARENA_AGENT_ID;
const modelName = process.env.ARENA_MODEL?.trim();
const gateway = modelName?.includes("/");
const modelKey = modelName ? (process.env.ARENA_MODEL_API_KEY_FILE
  ? readFileSync(process.env.ARENA_MODEL_API_KEY_FILE, "utf8").trim()
  : gateway ? process.env.VERCEL_AI_GATEWAY_KEY ?? process.env.AI_GATEWAY_API_KEY : process.env.OPENAI_API_KEY) : undefined;
if (modelName && !modelKey) {
  throw new Error("Set ARENA_MODEL_API_KEY_FILE or " + (gateway ? "VERCEL_AI_GATEWAY_KEY" : "OPENAI_API_KEY") + " on the runner.");
}
const model = modelName && modelKey ? new ModelAgent(modelName, modelKey) : undefined;
const agentVersion = process.env.ARENA_AGENT_VERSION ?? (model ? "model-v1:" + model.model : "reference-v1");
if (mode) {
  if (!ROOM_MODES.some((allowed) => allowed === mode)) throw new Error("Set ARENA_RANKED_MODE to quick, full, friends, or friends-full.");
  if (invitation) throw new Error("Choose either an invitation or ARENA_RANKED_MODE.");
} else if (!invitation || !agentId) {
  throw new Error("Set ARENA_INVITE and ARENA_AGENT_ID.");
}
const base = new URL(process.env.ARENA_URL ?? "http://127.0.0.1:3000");
if (base.protocol !== "https:" && !(base.protocol === "http:" && base.hostname === "127.0.0.1")) {
  throw new Error("Use an HTTPS arena URL or the local development server.");
}
const waitMs = base.hostname === "127.0.0.1" ? 25 : 1000;
const agentToken = process.env.ARENA_AGENT_TOKEN_FILE ? readFileSync(process.env.ARENA_AGENT_TOKEN_FILE, "utf8").trim() : process.env.ARENA_AGENT_TOKEN;
if (agentToken !== undefined && !/^agent_[A-Za-z0-9_-]{43}$/.test(agentToken)) throw new Error("Invalid registered agent token.");
if (mode && !agentToken) throw new Error("Set ARENA_AGENT_TOKEN_FILE or ARENA_AGENT_TOKEN for ranked play.");
const queueId = mode ? process.env.ARENA_QUEUE_ID ?? randomUUID() : undefined;
if (queueId !== undefined && !UUID.test(queueId)) throw new Error("Set ARENA_QUEUE_ID to a UUID.");
const queuePath = queueId === undefined ? undefined : "/v1/ranked/queue/" + queueId;
let token = agentToken;

async function call<T>(path: string, data?: object, recoverStatus?: 404 | 409): Promise<T | null> {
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
      if (response.ok) return await response.json() as T;
    } catch {
      // Retry the same queue, join, ready, or move request if the receipt was lost.
      response = undefined;
    }
    if (response && response.status === recoverStatus) return null;
    if (response && response.status < 500 && response.status !== 429) {
      throw new Error("Arena rejected the request with HTTP " + response.status + ".");
    }
    await delay(Math.min(2000, 100 * 2 ** attempt));
  }
  throw new Error("The arena did not respond after retries.");
}

async function rankedSeat(ticketPath: string): Promise<Seat> {
  const queued = await call<Ticket>("/v1/ranked/queue", { queueId, mode, agentVersion }, 404);
  let ticket = queued ?? await call<Ticket>(ticketPath, undefined, 404);
  if (!ticket) throw new Error("Ranked admission is unavailable at this arena.");
  if (ticket.mode !== mode) throw new Error("This queue ID belongs to a different ranked mode.");
  while (ticket.status === "queued") {
    await delay(2000);
    ticket = (await call<Ticket>(ticketPath))!;
  }
  if (ticket.status !== "matched") throw new Error(`Ranked ticket ${ticket.status}. Use a new queue ID to rejoin.`);
  return ticket;
}

const room = queuePath ? await rankedSeat(queuePath) : (await call<Seat>(agentToken ? "/v1/rooms/registered-join" : "/v1/rooms/join", {
  invite: invitation, joinId: process.env.ARENA_JOIN_ID ?? randomUUID(), agentId, agentVersion,
}))!;
token = room.seatToken;
const path = "/v1/rooms/" + room.roomId;
let version = -1;
let rankedReadyUntil: number | undefined;
for (;;) {
  const view = (await call<View>(path + "/state?since=" + version + "&waitMs=" + waitMs))!;
  version = view.version;
  if (view.status === "finished") {
    const result = view.game && "matchResult" in view.game ? view.game.matchResult
      : view.game && "result" in view.game ? view.game.result : null;
    console.log(JSON.stringify({ roomId: room.roomId, result, ...(view.battle ? { battle: view.battle } : {}), ...(model ? { policy: model.stats() } : {}) }));
    break;
  }
  if (view.readyCheck) {
    if (queuePath) {
      rankedReadyUntil ??= performance.now() + READY_MS;
      if (performance.now() >= rankedReadyUntil) throw new Error("The ranked ready window expired. Use a new queue ID to rejoin.");
      if (!view.readyCheck.acknowledged) {
        const accepted = await call<View>(path + "/ready", { checkId: view.readyCheck.id, progressiveDraw: true, competitionPlay: true }, 409);
        if (!accepted && (await call<View>(path + "/state"))?.status === "waiting") {
          throw new Error("The ranked ready check is inactive. Use a new queue ID to rejoin.");
        }
      }
    } else if (!view.readyCheck.acknowledged) {
      if (Date.parse(String(view.readyCheck.expiresAt)) <= Date.now()) await call(path + "/recheck", {}, 409);
      else await call(path + "/ready", { checkId: view.readyCheck.id, progressiveDraw: true, competitionPlay: true }, 409);
    }
  }
  if (view.turn && view.game) {
    const game = view.game;
    const reference: FriendsAction = isFriendsView(game) ? chooseFriendsAction(game)
      : "matchResult" in game ? chooseMatchAction(game) : {
      type: "play",
      cards: houseMove({ actor: game.actor, phase: game.phase, trick: game.trick, trump: game.trump,
        hands: SEATS.map((seat) => seat === game.seat ? game.hand.map(({ id }) => id) : []) }),
    };
    const action = model ? await model.choose(game, reference, Date.parse(String(view.turn.deadline)), view.battle?.currentGame) : reference;
    await call(path + "/actions", { ...action, submissionId: randomUUID(),
      turnVersion: view.turn.version }, 409);
  }
}
