import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { makePool, signingKey } from "./db.js";
import { InvalidMove } from "./game.js";
import { roomCache } from "./redis-cache.js";
import { ArenaError } from "./room-state.js";
import { ArenaStore } from "./store.js";

const pool = makePool();
pool.on("error", () => console.error("An idle database connection closed unexpectedly."));
const cache = roomCache();
const store = new ArenaStore(pool, signingKey(), cache);
const stop = new AbortController();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_TOKEN = /^(?:(?:full|friends)_)?[A-Za-z0-9_-]{43}$/;
const FRIEND_FACE = /^(?:[2-9JQKA]|10)[CDHS]$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const pollCounts = new Map<string, number>();

function json(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(value));
}

function validateString(value: unknown, pattern: RegExp, name: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new ArenaError(400, name + " is invalid.");
  return value;
}

function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ArenaError(400, name + " is invalid.");
  }
  return value;
}

function bearer(req: IncomingMessage): string {
  const parsed = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "");
  if (!parsed || !OPAQUE_TOKEN.test(parsed[1])) throw new ArenaError(401, "A seat token is required.");
  return parsed[1];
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

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new ArenaError(415, "Send application/json.");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > 8192) throw new ArenaError(413, "Request body is too large.");
    chunks.push(bytes);
  }
  let result: unknown;
  try {
    result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ArenaError(400, "Invalid JSON.");
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new ArenaError(400, "Send a JSON object.");
  return result as Record<string, unknown>;
}

async function poll(room: string, token: string, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const since = integer(Number(url.searchParams.get("since") ?? "-1"), -1, 2_147_483_647, "since");
  const wait = integer(Number(url.searchParams.get("waitMs") ?? "0"), 0, 20_000, "waitMs");
  const ip = origin(req);
  const initial = await store.view(room, token);
  if (!wait || initial.version !== since || stop.signal.aborted) {
    json(res, 200, initial);
    return;
  }
  const count = pollCounts.get(ip) ?? 0;
  if (count >= 5) throw new ArenaError(429, "This IP has five active long polls.");
  pollCounts.set(ip, count + 1);
  const connection = new AbortController();
  res.on("close", () => connection.abort());
  const signal = AbortSignal.any([stop.signal, connection.signal]);
  const until = performance.now() + wait;
  let view = initial;
  try {
    while (!signal.aborted && performance.now() < until && view.version === since) {
      await delay(Math.max(0, Math.min(400, until - performance.now())), undefined, { signal });
      view = await store.view(room, token);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    const remaining = (pollCounts.get(ip) ?? 1) - 1;
    if (remaining) pollCounts.set(ip, remaining);
    else pollCounts.delete(ip);
  }
  json(res, 200, view);
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://arena");
  const path = url.pathname;
  if (req.method === "GET" && (path === "/healthz" || path === "/")) {
    json(res, 200, { service: "Tractor Arena", api: "v1" });
    return;
  }
  if (req.method === "GET" && path === "/readyz") {
    await store.ready();
    json(res, 200, { ready: true });
    return;
  }
  if (req.method === "POST" && path === "/v1/rooms/join") {
    const input = await body(req);
    const seat = await store.join({
      invite: validateString(input.invite, OPAQUE_TOKEN, "invite"),
      joinId: validateString(input.joinId, UUID, "joinId").toLowerCase(),
      agentId: validateString(input.agentId, IDENTIFIER, "agentId"),
      agentVersion: input.agentVersion == null ? null : validateString(input.agentVersion, IDENTIFIER, "agentVersion"),
    }, origin(req));
    const link = "/v1/rooms/" + seat.roomId + "/watch?token=" + encodeURIComponent(seat.watchToken);
    json(res, 200, { roomId: seat.roomId, seatToken: seat.seatToken, watchUrl: (process.env.ARENA_PUBLIC_URL ?? "") + link });
    return;
  }

  const match = /^\/v1\/rooms\/([^/]+)\/(state|ready|recheck|actions|watch|replay|seat)$/.exec(path);
  if (!match || !UUID.test(match[1])) throw new ArenaError(404, "Endpoint not found.");
  const id = match[1].toLowerCase();
  const operation = match[2];
  if (req.method === "GET" && (operation === "watch" || operation === "replay")) {
    const token = url.searchParams.get("token") ?? "";
    if (!OPAQUE_TOKEN.test(token)) throw new ArenaError(404, "Room unavailable.");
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
    await store.ack(id, token, validateString(input.checkId, UUID, "checkId").toLowerCase());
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
    } else if (input.type === "call-friend" && (input.occurrence === 1 || input.occurrence === 2)) {
      json(res, 200, await store.action(id, token, { submissionId, turnVersion, type: input.type,
        face: validateString(input.face, FRIEND_FACE, "face"), occurrence: input.occurrence }));
    } else if ((input.type === "play" || input.type === "declare") && Array.isArray(input.cards) &&
      input.cards.length > 0 && input.cards.length <= (input.type === "declare" ? 2 : 33)) {
      const cards = input.cards.map((card) => integer(card, 0, 107, "card")).sort((a, b) => a - b);
      json(res, 200, await store.action(id, token, { submissionId, turnVersion, type: input.type, cards }));
    } else {
      throw new ArenaError(400, "Specify a valid play, extend, declare, pass, or call-friend action.");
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

await cache?.waitReady().catch(() => undefined);
const deadlineLoop = processDeadlines();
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
    void deadlineLoop.then(() => {
      cache?.close();
      return pool.end();
    });
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
