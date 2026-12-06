import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { InvalidMove } from "../src/game.js";
import { body, IDENTIFIER, json, parseAction, UUID, validateString } from "../src/http.js";
import { activeTurn, after, ArenaError, canExtendTurn, drawClock, gameSeatView, hashToken, houseAction,
  initialChips, planAction, READY_MS, ROOM_MODES, startGame, statusFor, tableSeats, turnMs, turnReceipt } from "../src/room-state.js";
import type { Member, Receipt, RoomSnapshot } from "../src/room-state.js";

const args = process.argv.slice(2);
const flag = args[0]?.slice(2);
const mode = ROOM_MODES.find(value => args[0]?.startsWith("--") && value === flag) ?? "quick";
if (args[0]?.startsWith("--")) {
  if (!ROOM_MODES.some(value => value === flag)) throw new Error("Use --quick, --full, --friends, or --friends-full.");
  args.shift();
}
const roomId = randomUUID();
const prefix = mode.startsWith("friends") ? "friends_" : mode === "full" ? "full_" : "";
const invite = prefix + randomBytes(32).toString("base64url");
const token = prefix + randomBytes(32).toString("base64url");
const checkId = randomUUID();
const seats: Member[] = tableSeats(mode).map(slot => ({
  slot, agent_id: slot === 0 ? "arena-check-candidate" : "arena-check-companion-" + slot,
  agent_version: slot === 0 ? "check-v1" : "reference-v1", token_hash: "", join_id_hash: "",
  ready_id: slot === 0 ? null : checkId, game_seat: slot, chips: initialChips(mode), forfeited: false,
}));
let room: RoomSnapshot = { id: roomId, seats, status: statusFor(mode, "waiting"), version: 1,
  invite_expires_at: after(new Date(), 300_000), ready_id: checkId, ready_deadline: after(new Date(), READY_MS),
  game: null, turn_deadline: null, extended: false };
const receipts = new Map<string, { fingerprint: string; receipt: Receipt }>();
let admitted = false;
let moves = 0;
const path = "/v1/rooms/" + roomId;

function stepCompanions() {
  while (room.game && !room.game.result) {
    const actor = activeTurn(room.game).actor;
    if (actor === 0) return;
    room = planAction(room, room.seats[actor], { ...houseAction(room.game), submissionId: "", turnVersion: room.version }, new Date()).room;
  }
}

function state() {
  const game = room.game;
  const turn = game && activeTurn(game);
  return {
    roomId, version: room.version, status: game?.result ? "finished" : game ? "playing" : "waiting",
    roster: room.seats.map(seat => ({ slot: seat.slot, agentId: seat.agent_id, agentVersion: seat.agent_version,
      ready: Boolean(seat.ready_id), forfeited: false })),
    yourSlot: 0, chips: room.seats[0].chips, forfeited: false,
    readyCheck: room.game ? null : { id: checkId, expiresAt: room.ready_deadline, acknowledged: false },
    turn: turn?.actor === 0 && room.turn_deadline
      ? { version: room.version, deadline: room.turn_deadline, type: turn.phase,
        canExtend: canExtendTurn(turn) && !room.extended && room.seats[0].chips > 0 }
      : null,
    game: game ? { ...gameSeatView(game, 0), ...drawClock(game, room.turn_deadline) } : null,
  };
}

const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
  try {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "POST" && pathname === "/v1/rooms/join") {
      const input = await body(req);
      if (input.invite !== invite) throw new ArenaError(404, "Invitation unavailable.");
      const joinId = hashToken(validateString(input.joinId, UUID, "joinId").toLowerCase());
      const id = validateString(input.agentId, IDENTIFIER, "agentId");
      if (admitted && (room.seats[0].join_id_hash !== joinId || room.seats[0].agent_id !== id)) {
        throw new ArenaError(409, "The candidate seat is occupied.");
      }
      room.seats[0].agent_id = id;
      room.seats[0].join_id_hash = joinId;
      room.seats[0].agent_version = input.agentVersion === undefined ? null : validateString(input.agentVersion, IDENTIFIER, "agentVersion");
      admitted = true;
      return json(res, 200, { roomId, seatToken: token });
    }
    if (!admitted || req.headers.authorization !== "Bearer " + token) throw new ArenaError(404, "Room unavailable.");
    if (req.method === "GET" && pathname === path + "/state") return json(res, 200, state());
    if (req.method === "POST" && pathname === path + "/ready") {
      const input = await body(req);
      if (input.checkId !== checkId || input.progressiveDraw !== true || input.competitionPlay !== true) {
        throw new ArenaError(400, "Acknowledge the ready check and both competition capabilities.");
      }
      if (!room.game) {
        if (room.ready_deadline! <= new Date()) throw new ArenaError(409, "The ready check expired.");
        const game = startGame(mode, true, true);
        room = { ...room, game, ready_id: null, ready_deadline: null, status: statusFor(mode, "playing"),
          turn_deadline: after(new Date(), turnMs(game)), version: room.version + 1 };
        room.seats[0].ready_id = checkId;
        stepCompanions();
      }
      return json(res, 200, state());
    }
    if (req.method === "POST" && pathname === path + "/actions") {
      const action = parseAction(await body(req));
      const fingerprint = JSON.stringify(action);
      const previous = receipts.get(action.submissionId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new ArenaError(409, "Submission ID already used.");
        return json(res, 200, previous.receipt);
      }
      const update = planAction(room, room.seats[0], action, new Date());
      const receipt = turnReceipt(update);
      receipts.set(action.submissionId, { fingerprint, receipt });
      if (update.kind === "played") moves++;
      room = update.room;
      stepCompanions();
      return json(res, 200, receipt);
    }
    throw new ArenaError(404, "Endpoint unavailable in the local conformance check.");
  } catch (error) {
    if (error instanceof ArenaError) json(res, error.status, { error: error.message });
    else if (error instanceof InvalidMove) json(res, 422, { error: error.message });
    else {
      console.error(error);
      json(res, 500, { error: "The local checker failed." });
    }
  }
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("The local checker did not get a port.");
const [command, ...commandArgs] = args.length ? args : [process.execPath, fileURLToPath(new URL("../src/runner.js", import.meta.url))];
// Pass through the runner's own ARENA_* settings, such as model or policy options. The checker supplies the room
// connection itself, so connection variables that would point the runner elsewhere are dropped and replaced below.
const connection = /^ARENA_(URL|INVITE|INVITE_FILE|JOIN_ID|AGENT_ID|AGENT_VERSION|AGENT_TOKEN|AGENT_TOKEN_FILE|RANKED_MODE|QUEUE_ID)$/;
const config = Object.fromEntries(Object.entries(process.env).filter(([key]) => !connection.test(key)));
const child = spawn(command, commandArgs, { env: { ...config, ARENA_URL: "http://127.0.0.1:" + address.port,
  ARENA_INVITE: invite, ARENA_AGENT_ID: seats[0].agent_id, ARENA_AGENT_VERSION: "check-v1" },
  stdio: ["ignore", "ignore", "inherit"] });
const timeLimit = setTimeout(() => child.kill("SIGKILL"), mode.endsWith("full") ? 1_800_000 : 300_000);
try {
  const [code, signal] = await once(child, "exit");
  if (code !== 0 || !room.game?.result || !moves) {
    throw new Error("The runner did not complete the " + mode + " game before exiting" + (signal ? " (" + signal + ")." : "."));
  }
  console.log(JSON.stringify({ passed: true, ruleset: room.game.ruleset, moves, result: room.game.result }));
} finally {
  clearTimeout(timeLimit);
  server.closeAllConnections();
  server.close();
}
