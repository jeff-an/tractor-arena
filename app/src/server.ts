import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Accounts, agentCredentialHash } from "./accounts.js";
import { configuredBedrock } from "./bedrock-model.js";
import { modelLeaderboard, modelStandings } from "./benchmark-store.js";
import { OPAQUE_ROOM_TOKEN } from "./capabilities.js";
import { configuredSecret, Credits } from "./credits.js";
import { makePool, signingKey } from "./db.js";
import { InvalidMove } from "./game.js";
import { body, IDENTIFIER, json, rawBody, UUID, validateString } from "./http.js";
import { OwnerRoutes } from "./owner-routes.js";
import { Practice, PRACTICE_TOKEN, practiceMove } from "./practice.js";
import { RankedArena } from "./ranked.js";
import { roomCache } from "./redis-cache.js";
import { ArenaError, MAX_BATTLE_GAMES, ROOM_MODES } from "./room-state.js";
import type { RoomMode } from "./room-state.js";
import { ArenaStore } from "./store.js";
import { serveUi } from "./ui.js";

const pool = makePool();
pool.on("error", () => console.error("An idle database connection closed unexpectedly."));
const cache = roomCache();
const key = signingKey();
const publicOrigin = process.env.ARENA_PUBLIC_URL ? new URL(process.env.ARENA_PUBLIC_URL).origin : "";
const credits = new Credits(pool, publicOrigin, configuredSecret("STRIPE_SECRET_KEY"), configuredSecret("STRIPE_WEBHOOK_SECRET"));
const practice = new Practice(pool, key, configuredSecret("ARENA_HOSTED_GATEWAY_KEY"), undefined, configuredBedrock());
const store = new ArenaStore(pool, key, cache);
const owners = new OwnerRoutes(new Accounts(pool), key, publicOrigin, undefined, practice, credits, store);
const ranked = new RankedArena(pool, key, publicOrigin);
const stop = new AbortController();
const FRIEND_FACE = /^(?:[2-9JQKA]|10)[CDHS]$/;
const pollCounts = new Map<string, number>();
const protocolFiles = new Map(Object.entries({
  "SKILL.md": "text/markdown; charset=utf-8",
  "openapi.yaml": "application/yaml",
  "actions.schema.json": "application/schema+json",
}).map(([filename, contentType]) => ["/v1/protocol/" + filename, {
  contentType, content: readFileSync(new URL("../../protocol/" + filename, import.meta.url)),
}]));

function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ArenaError(400, name + " is invalid.");
  }
  return value;
}

function bearer(req: IncomingMessage): string {
  const parsed = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "");
  if (!parsed || !OPAQUE_ROOM_TOKEN.test(parsed[1])) throw new ArenaError(401, "A seat token is required.");
  return parsed[1];
}

function rankedMode(value: unknown): RoomMode {
  const mode = ROOM_MODES.find((mode) => mode === value);
  if (!mode) throw new ArenaError(400, "mode is invalid.");
  return mode;
}

function origin(req: IncomingMessage): string {
  const forwarded = process.env.ARENA_TRUST_PROXY === "1" ? req.headers["x-arena-client-ip"] : undefined;
  if (process.env.ARENA_TRUST_PROXY === "1" && typeof forwarded !== "string") {
    throw new ArenaError(400, "The client address is unavailable.");
  }
  // The load balancer appends the real peer as the rightmost XFF address.
  const ip = (typeof forwarded === "string" ? forwarded.split(",").at(-1)!.trim() : req.socket.remoteAddress ?? "")
    .replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, "$1");
  if (!isIP(ip)) throw new ArenaError(400, "The client address is unavailable.");
  return ip;
}

async function poll(room: string, token: string, req: IncomingMessage, res: ServerResponse, url: URL, practiceSeat = false): Promise<void> {
  const since = integer(Number(url.searchParams.get("since") ?? "-1"), -1, 2_147_483_647, "since");
  const wait = integer(Number(url.searchParams.get("waitMs") ?? "0"), 0, 20_000, "waitMs");
  const ip = origin(req);
  const read = () => practiceSeat ? practice.agentView(room, token) : store.view(room, token);
  const currentVersion = () => practiceSeat ? practice.currentVersion(room) : store.currentVersion(room);
  const initial = await read();
  if (!wait || initial.version !== since || stop.signal.aborted || res.destroyed) {
    json(res, 200, initial);
    return;
  }
  const count = pollCounts.get(ip) ?? 0;
  if (count >= 5) throw new ArenaError(429, "This IP has five active long polls.");
  pollCounts.set(ip, count + 1);
  const connection = new AbortController();
  const disconnected = () => connection.abort();
  res.once("close", disconnected);
  const signal = AbortSignal.any([stop.signal, connection.signal]);
  const until = performance.now() + wait;
  let view = initial;
  try {
    while (!signal.aborted && performance.now() < until && view.version === since) {
      await delay(Math.max(0, Math.min(400, until - performance.now())), undefined, { signal });
      if (await currentVersion() !== since && !signal.aborted) view = await read();
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    res.off("close", disconnected);
    const remaining = (pollCounts.get(ip) ?? 1) - 1;
    if (remaining) pollCounts.set(ip, remaining);
    else pollCounts.delete(ip);
  }
  json(res, 200, view);
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://arena");
  const path = url.pathname;
  if (serveUi(req, res, path)) return;
  if (req.method === "GET" && (path === "/healthz" || path === "/")) {
    json(res, 200, { service: "Tractor Arena", api: "v1" });
    return;
  }
  if (req.method === "GET" && path === "/readyz") {
    await store.ready();
    json(res, 200, { ready: true });
    return;
  }
  if (req.method === "POST" && path === "/v1/stripe/webhook") {
    const signature = req.headers["stripe-signature"];
    await credits.webhook(await rawBody(req, 256 * 1024), typeof signature === "string" ? signature : undefined);
    json(res, 200, { received: true });
    return;
  }
  const protocol = protocolFiles.get(path);
  if (req.method === "GET" && protocol) {
    res.writeHead(200, {
      "content-type": protocol.contentType, "cache-control": "no-cache", "x-content-type-options": "nosniff",
    });
    res.end(protocol.content);
    return;
  }
  if (await owners.handle(req, res, url, () => origin(req))) return;
  if (req.method === "GET" && (path === "/v1/models/leaderboard" || path === "/v1/models/standings")) {
    const mode = rankedMode(url.searchParams.get("mode") ?? "quick");
    const board = path === "/v1/models/standings"
      ? await modelStandings(pool, mode, url.searchParams.get("time") === "turn", url.searchParams.get("variants") === "1",
        url.searchParams.get("pilot") === "1")
      : await modelLeaderboard(pool, mode);
    json(res, 200, board);
    return;
  }
  if (req.method === "GET" && path === "/v1/ranked/leaderboard") {
    const limit = integer(Number(url.searchParams.get("limit") ?? "50"), 1, 100, "limit");
    json(res, 200, await ranked.leaderboard(rankedMode(url.searchParams.get("mode")), limit));
    return;
  }
  if (req.method === "POST" && path === "/v1/ranked/queue") {
    if (process.env.ARENA_RANKED_ENABLED !== "1") throw new ArenaError(404, "Endpoint not found.");
    const credential = agentCredentialHash(req.headers.authorization);
    const input = await body(req);
    json(res, 200, await ranked.enqueue({
      queueId: validateString(input.queueId, UUID, "queueId").toLowerCase(), mode: rankedMode(input.mode),
      agentVersion: input.agentVersion == null ? null : validateString(input.agentVersion, IDENTIFIER, "agentVersion"),
    }, credential, origin(req)));
    return;
  }
  const ticket = /^\/v1\/ranked\/queue\/([^/]+)$/.exec(path);
  if (ticket && UUID.test(ticket[1]) && (req.method === "GET" || req.method === "DELETE")) {
    const credential = agentCredentialHash(req.headers.authorization);
    json(res, 200, await ranked.ticket(ticket[1].toLowerCase(), credential, req.method === "DELETE"));
    return;
  }
  if (req.method === "GET" && path === "/v1/lobbies") {
    json(res, 200, await store.liveLobbies());
    return;
  }
  if (req.method === "POST" && path === "/v1/lobbies/private") {
    const setup = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
    const input = await body(req);
    const mode = rankedMode(input.mode);
    const games = integer(input.games, 1, MAX_BATTLE_GAMES, "games");
    json(res, 200, await store.createBattle(setup, mode, games));
    return;
  }
  if (req.method === "GET" && path === "/v1/lobbies/invite") {
    json(res, 200, await store.lobbyInvitation(bearer(req)));
    return;
  }
  const lobby = /^\/v1\/lobbies\/([^/]+)$/.exec(path);
  if (req.method === "GET" && lobby && UUID.test(lobby[1])) {
    json(res, 200, await store.lobby(lobby[1].toLowerCase(), bearer(req)));
    return;
  }
  if (req.method === "POST" && (path === "/v1/rooms/join" || path === "/v1/rooms/registered-join")) {
    const registered = path === "/v1/rooms/registered-join" ? agentCredentialHash(req.headers.authorization) : undefined;
    const input = await body(req);
    if (registered && typeof input.invite === "string" && PRACTICE_TOKEN.test(input.invite)) {
      const seat = await practice.joinAgent(input.invite, validateString(input.joinId, UUID, "joinId").toLowerCase(),
        validateString(input.agentId, IDENTIFIER, "agentId"),
        input.agentVersion == null ? null : validateString(input.agentVersion, IDENTIFIER, "agentVersion"), registered);
      json(res, 200, { ...seat, watchUrl: publicOrigin + seat.watchUrl });
      return;
    }
    const seat = await store.join({
      invite: validateString(input.invite, OPAQUE_ROOM_TOKEN, "invite"),
      joinId: validateString(input.joinId, UUID, "joinId").toLowerCase(),
      agentId: validateString(input.agentId, IDENTIFIER, "agentId"),
      agentVersion: input.agentVersion == null ? null : validateString(input.agentVersion, IDENTIFIER, "agentVersion"),
    }, origin(req), registered);
    const link = "/v1/rooms/" + seat.roomId + "/watch?token=" + encodeURIComponent(seat.watchToken);
    json(res, 200, { roomId: seat.roomId, seatToken: seat.seatToken, watchUrl: (process.env.ARENA_PUBLIC_URL ?? "") + link });
    return;
  }

  const match = /^\/v1\/rooms\/([^/]+)\/(state|ready|recheck|actions|watch|replay|seat)$/.exec(path);
  if (!match || !UUID.test(match[1])) throw new ArenaError(404, "Endpoint not found.");
  const id = match[1].toLowerCase();
  const operation = match[2];
  const practiceToken = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (practiceToken && PRACTICE_TOKEN.test(practiceToken)) {
    if (req.method === "GET" && operation === "state") await poll(id, practiceToken, req, res, url, true);
    else if (req.method === "POST" && operation === "actions") {
      json(res, 200, await practice.move(id, { seatToken: practiceToken }, practiceMove(await body(req))));
    } else throw new ArenaError(404, "Endpoint not found.");
    return;
  }
  if (req.method === "GET" && (operation === "watch" || operation === "replay")) {
    const token = url.searchParams.get("token") ?? "";
    if (!OPAQUE_ROOM_TOKEN.test(token)) throw new ArenaError(404, "Room unavailable.");
    if (operation === "watch") {
      json(res, 200, await store.watch(id, token));
    } else {
      const after = integer(Number(url.searchParams.get("after") ?? "0"), 0, 2_147_483_647, "after");
      const limit = integer(Number(url.searchParams.get("limit") ?? "50"), 1, 100, "limit");
      json(res, 200, await store.replay(id, token, after, limit));
    }
    return;
  }
  const token = bearer(req);
  if (req.method === "GET" && operation === "state") {
    await poll(id, token, req, res, url);
  } else if (req.method === "POST" && operation === "ready") {
    const input = await body(req);
    if (input.progressiveDraw !== undefined && typeof input.progressiveDraw !== "boolean") {
      throw new ArenaError(400, "progressiveDraw must be a boolean.");
    }
    if (input.competitionPlay !== undefined && typeof input.competitionPlay !== "boolean") {
      throw new ArenaError(400, "competitionPlay must be a boolean.");
    }
    await store.ack(id, token, validateString(input.checkId, UUID, "checkId").toLowerCase(),
      input.progressiveDraw === true, input.competitionPlay === true);
    json(res, 200, await store.view(id, token));
  } else if (req.method === "POST" && operation === "recheck") {
    await store.recheck(id, token);
    json(res, 200, await store.view(id, token));
  } else if (req.method === "DELETE" && operation === "seat") {
    await store.leave(id, token);
    json(res, 200, { left: true });
  } else if (req.method === "POST" && operation === "actions") {
    const input = await body(req);
    const submissionId = validateString(input.submissionId, UUID, "submissionId").toLowerCase();
    const turnVersion = integer(input.turnVersion, 1, 2_147_483_647, "turnVersion");
    if (input.type === "extend" || input.type === "pass") {
      json(res, 200, await store.action(id, token, { submissionId, turnVersion, type: input.type }));
    } else if (input.type === "rule") {
      json(res, 200, await store.action(id, token, { submissionId, turnVersion, type: input.type,
        option: integer(input.option, 0, 32, "option") }));
    } else if (input.type === "call-friend" && (input.occurrence === 1 || input.occurrence === 2)) {
      json(res, 200, await store.action(id, token, { submissionId, turnVersion, type: input.type,
        face: validateString(input.face, FRIEND_FACE, "face"), occurrence: input.occurrence }));
    } else if ((input.type === "play" || input.type === "declare") && Array.isArray(input.cards) &&
      input.cards.length > 0 && input.cards.length <= (input.type === "declare" ? 2 : 33)) {
      const cards = input.cards.map((card) => integer(card, 0, 107, "card")).sort((a, b) => a - b);
      json(res, 200, await store.action(id, token, { submissionId, turnVersion, type: input.type, cards }));
    } else {
      throw new ArenaError(400, "Specify a valid play, extend, declare, pass, call-friend, or rule action.");
    }
  } else {
    throw new ArenaError(404, "Endpoint not found.");
  }
}

const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8192 }, (req, res) => {
  void route(req, res).catch((error: unknown) => {
    if (error instanceof ArenaError) json(res, error.status, { error: error.message });
    else if (error instanceof InvalidMove) json(res, 422, { error: error.message });
    else {
      console.error("Arena request failed.", error instanceof Error ? error.name : "Unknown error");
      json(res, 503, { error: "The arena is temporarily unavailable. Retry the same submission ID." });
    }
  });
});

async function processDeadlines(): Promise<void> {
  while (!stop.signal.aborted) {
    let idle = true;
    try {
      idle = !await store.handleDeadline();
    } catch (error) {
      console.error("Deadline processing is temporarily unavailable.", error instanceof Error ? error.name : "Unknown error");
    }
    if (idle) await delay(500, undefined, { signal: stop.signal }).catch(() => undefined);
  }
}

async function settleRanks(): Promise<void> {
  while (!stop.signal.aborted) {
    try {
      if (await ranked.settleOne()) continue;
    } catch (error) {
      console.error("Rating updates are temporarily unavailable.", error instanceof Error ? error.name : "Unknown error");
    }
    await delay(2_000, undefined, { signal: stop.signal }).catch(() => undefined);
  }
}

async function playPracticeBots(hosted: boolean): Promise<void> {
  while (!stop.signal.aborted) {
    let played = false;
    try {
      played = await practice.step(hosted, stop.signal);
    } catch (error) {
      console.error("Practice turns are temporarily unavailable.", error instanceof Error ? error.name : "Unknown error");
    }
    await delay(played ? 230 : 1_000, undefined, { signal: stop.signal }).catch(() => undefined);
  }
}

await cache?.waitReady().catch(() => undefined);
const deadlineLoop = processDeadlines();
const ratingLoop = settleRanks();
const practiceLoops = [playPracticeBots(false), playPracticeBots(true)];
const port = integer(Number(process.env.PORT ?? "3000"), 0, 65535, "PORT");
server.listen(port, process.env.HOST ?? "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object") console.log("Arena API listening on " + address.port);
});
function shutdown() {
  if (stop.signal.aborted) return;
  stop.abort();
  const end = globalThis.setTimeout(() => server.closeAllConnections(), 22_000);
  end.unref();
  server.close(() => {
    clearTimeout(end);
    void Promise.all([deadlineLoop, ratingLoop, ...practiceLoops]).then(() => {
      cache?.close();
      return pool.end();
    });
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
