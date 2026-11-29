import { roomDates } from "./redis-cache.js";
import type { RoomCache } from "./redis-cache.js";
import { ArenaError, hashToken, planAction, planTimeout, requireMember, turnReceipt } from "./room-state.js";
import type { Action, Receipt, RoomSnapshot, TurnUpdate } from "./room-state.js";
import type { StoredReceipt } from "./room-postgres.js";

const modeKey = (mode?: Pick<Mode, "battle">) => mode?.battle ? "arena:maintenance:v2:mode" : "arena:maintenance:v1:mode";
const roomKey = (epoch: string, id: string) => `arena:maintenance:v1:${epoch}:${id}`;
const receiptField = ({ slot, submission_id }: Pick<StoredReceipt, "slot" | "submission_id">) => `receipt:${slot}:${submission_id}`;
const eventField = (version: number) => `event:${version}`;
const runtimeTimeout = 350;
const operatorTimeout = 3000;

export type Mode = { epoch: string; phase: "pending" | "active" | "frozen"; rooms: string[]; battle?: true };
export type JournalFrame = { update: TurnUpdate; receipt?: StoredReceipt; recordedAt: string };

const changeMode = `
local current = redis.call('GET', KEYS[1]) or ''
if current ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

const removeMode = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('DEL', unpack(KEYS))
return 1
`;

// Use one write command for the snapshot, event, and receipt so a failed write cannot split them.
const append = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[2], 'version') ~= ARGV[2] then return 0 end
local deadline = tonumber(redis.call('HGET', KEYS[2], 'deadline'))
local now = redis.call('TIME')
local ms = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if not deadline or deadline == 0 or (ARGV[3] == 'timeout') ~= (deadline <= ms) then return 0 end
redis.call('HSET', KEYS[2], unpack(ARGV, 4))
return 1
`;

export const unavailableDuringMaintenance = () => new ArenaError(503, "The arena is completing database maintenance. Retry the same submission ID.");

export class MaintenanceJournal {
  constructor(private readonly redis: RoomCache) {}

  async mode(): Promise<Mode | null> {
    const [legacy, battle] = await this.redis.command<[string | null, string | null]>(
      ["MGET", modeKey(), modeKey({ battle: true })], runtimeTimeout);
    const value = battle ?? legacy;
    return value ? JSON.parse(value) as Mode : null;
  }

  async transition(previous: Mode | null, next: Mode): Promise<void> {
    const changed = await this.redis.command<number>(["EVAL", changeMode, "1", modeKey(next),
      previous ? JSON.stringify(previous) : "", JSON.stringify(next)], operatorTimeout);
    if (changed !== 1) throw new Error("The Redis maintenance mode changed. Recheck before retrying.");
  }

  async seed(mode: Mode, room: RoomSnapshot, receipts: StoredReceipt[]): Promise<void> {
    await this.redis.command(["HSET", roomKey(mode.epoch, room.id), "base", String(room.version),
      ...this.snapshotFields(room), ...receipts.flatMap((receipt) => [receiptField(receipt), JSON.stringify(receipt)])], operatorTimeout);
  }

  private snapshotFields(room: RoomSnapshot): string[] {
    return ["version", String(room.version), "snapshot", JSON.stringify(room), "deadline", String(room.turn_deadline?.getTime() ?? 0)];
  }

  async snapshot(mode: Mode, id: string): Promise<RoomSnapshot> {
    if (!mode.rooms.includes(id)) throw unavailableDuringMaintenance();
    const value = await this.redis.command<string | null>(["HGET", roomKey(mode.epoch, id), "snapshot"], runtimeTimeout);
    if (!value) throw unavailableDuringMaintenance();
    return roomDates(JSON.parse(value) as RoomSnapshot);
  }

  async currentVersion(mode: Mode, id: string): Promise<number> {
    if (!mode.rooms.includes(id)) throw unavailableDuringMaintenance();
    const value = await this.redis.command<string | null>(["HGET", roomKey(mode.epoch, id), "version"], runtimeTimeout);
    const version = Number(value);
    if (!Number.isSafeInteger(version) || version < 1) throw unavailableDuringMaintenance();
    return version;
  }

  private async commit(mode: Mode, update: TurnUpdate, now: Date, receipt?: StoredReceipt): Promise<boolean> {
    const { state: _, ...payload } = update.payload;
    const frame: JournalFrame = { update: { ...update, payload }, receipt, recordedAt: now.toISOString() };
    const room = update.room;
    const applied = await this.redis.command<number>(["EVAL", append, "2", modeKey(mode), roomKey(mode.epoch, room.id),
      JSON.stringify(mode), String(room.version - 1), update.kind, ...this.snapshotFields(room),
      eventField(room.version), JSON.stringify(frame), ...(receipt ? [receiptField(receipt), JSON.stringify(receipt)] : [])], runtimeTimeout);
    return applied === 1;
  }

  async action(mode: Mode, id: string, token: string, action: Action): Promise<Receipt> {
    const request_hash = hashToken(JSON.stringify(action));
    for (let attempt = 0; attempt < 2; attempt++) {
      const room = await this.snapshot(mode, id);
      const seat = requireMember(room.seats, token);
      const key = receiptField({ slot: seat.slot, submission_id: action.submissionId });
      const prior = await this.redis.command<string | null>(["HGET", roomKey(mode.epoch, id), key], runtimeTimeout);
      if (prior) {
        const receipt = JSON.parse(prior) as StoredReceipt;
        if (receipt.request_hash !== request_hash) throw new ArenaError(409, "The submission ID is already in use.");
        return receipt.response;
      }
      if (mode.phase !== "active") throw unavailableDuringMaintenance();
      // Read the snapshot again on contention so a racing retry can find the committed receipt.
      const now = new Date();
      const update = planAction(room, seat, action, now);
      const response = turnReceipt(update);
      if (await this.commit(mode, update, now, { slot: seat.slot, submission_id: action.submissionId, request_hash, response })) {
        return response;
      }
    }
    throw new ArenaError(409, "This turn is inactive.");
  }

  async handleDeadline(mode: Mode): Promise<boolean> {
    if (mode.phase !== "active") return false;
    const now = new Date();
    const deadlines = await Promise.all(mode.rooms.map(async (id) => ({ id, time: Number(await this.redis.command<string | null>(
      ["HGET", roomKey(mode.epoch, id), "deadline"], runtimeTimeout)) })));
    const next = deadlines.filter(({ time }) => time > 0 && time <= now.getTime()).sort((a, b) => a.time - b.time)[0];
    if (!next) return false;
    const update = planTimeout(await this.snapshot(mode, next.id), now);
    return update ? this.commit(mode, update, now) : false;
  }

  async versions(mode: Mode, id: string): Promise<[number, number]> {
    const [base, final] = await this.redis.command<[string | null, string | null]>(
      ["HMGET", roomKey(mode.epoch, id), "base", "version"], operatorTimeout);
    if (base === null || final === null) throw new Error("A maintenance journal is missing. Keep the Postgres fence active.");
    const first = Number(base);
    const last = Number(final);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) {
      throw new Error("A maintenance journal has invalid versions. Keep the Postgres fence active.");
    }
    return [first, last];
  }

  async frames(mode: Mode, id: string, first: number, last: number): Promise<JournalFrame[]> {
    const fields = Array.from({ length: last - first + 1 }, (_, index) => eventField(first + index));
    const records = await this.redis.command<Array<string | null>>(["HMGET", roomKey(mode.epoch, id), ...fields], operatorTimeout);
    return records.map((value, index) => {
      if (!value) throw new Error("A maintenance journal entry is missing. Keep the Postgres fence active.");
      const frame = JSON.parse(value) as JournalFrame;
      const room = roomDates(frame.update.room);
      if (room.id !== id || room.version !== first + index) throw new Error("A maintenance journal entry is out of order.");
      frame.update.room = room;
      if (frame.update.kind !== "extended") frame.update.payload.state = room.game;
      return frame;
    });
  }

  async remove(mode: Mode): Promise<void> {
    const keys = [modeKey(mode), ...mode.rooms.map((id) => roomKey(mode.epoch, id))];
    const removed = await this.redis.command<number>(["EVAL", removeMode, String(keys.length), ...keys,
      JSON.stringify(mode)], operatorTimeout);
    if (removed !== 1) throw new Error("The Redis maintenance mode changed. Recheck before retrying.");
  }
}
