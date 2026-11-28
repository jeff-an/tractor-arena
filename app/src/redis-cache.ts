import { createClient } from "@redis/client";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { RoomSnapshot } from "./room-state.js";

const roomKey = (id: string) => "arena:snapshot:v1:" + id;
const options = { timeout: 100, rejectInFlight: true };

// A slow replica may finish warming the cache after a later turn has already been mirrored.
const putLatest = `
local cached = redis.call('GET', KEYS[1])
if cached then
  local separator = string.find(cached, '|', 1, true)
  if separator and tonumber(string.sub(cached, 1, separator - 1)) > tonumber(ARGV[1]) then return 0 end
end
redis.call('SET', KEYS[1], ARGV[1] .. '|' .. ARGV[2], 'EX', 120)
return 1
`;

export class RoomCache {
  private warned = false;

  constructor(private readonly client: ReturnType<typeof createClient>) {
    client.on("error", () => this.warn());
    client.on("ready", () => { this.warned = false; });
    void client.connect().catch(() => this.warn());
  }

  async command<T>(args: string[], timeout = options.timeout): Promise<T> {
    return this.client.sendCommand<T>(args, { ...options, timeout });
  }

  async waitReady(): Promise<void> {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (this.client.isReady) return;
      await delay(100);
    }
    throw new Error("Redis did not become ready.");
  }

  private warn(): void {
    if (!this.warned) console.error("Arena Redis snapshots are temporarily unavailable.");
    this.warned = true;
  }

  async load(id: string): Promise<RoomSnapshot | undefined> {
    if (!this.client.isReady) return undefined;
    try {
      const value = await this.command<string | null>(["GET", roomKey(id)]);
      if (!value) return undefined;
      const separator = value.indexOf("|");
      const room = JSON.parse(value.slice(separator + 1)) as RoomSnapshot;
      if (separator < 0 || room.id !== id || String(room.version) !== value.slice(0, separator) ||
          !room.game || !Array.isArray(room.seats)) return undefined;
      return roomDates(room);
    } catch {
      this.warn();
      return undefined;
    }
  }

  async save(room: RoomSnapshot): Promise<void> {
    if (!this.client.isReady || !room.game) return;
    try {
      await this.command(["EVAL", putLatest, "1", roomKey(room.id), String(room.version), JSON.stringify(room)]);
    } catch {
      this.warn();
    }
  }

  close(): void {
    if (this.client.isOpen) this.client.destroy();
  }
}

export function roomDates(room: RoomSnapshot): RoomSnapshot {
  return { ...room, invite_expires_at: new Date(room.invite_expires_at),
    ready_deadline: room.ready_deadline ? new Date(room.ready_deadline) : null,
    turn_deadline: room.turn_deadline ? new Date(room.turn_deadline) : null };
}

export function roomCache(): RoomCache | undefined {
  const url = process.env.ARENA_REDIS_URL;
  const path = process.env.ARENA_REDIS_SOCKET;
  if (!url && !path) return undefined;
  if (url && path) throw new Error("Configure one Redis endpoint.");
  const secret = process.env.ARENA_REDIS_PASSWORD_FILE;
  if (!secret) throw new Error("ARENA_REDIS_PASSWORD_FILE is required.");
  if (url && (new URL(url).username || new URL(url).password)) throw new Error("Keep Redis credentials in the password file.");
  return new RoomCache(createClient({ url, socket: { path, connectTimeout: 500 }, disableOfflineQueue: true,
    username: "arena", password: readFileSync(secret, "utf8").trim() }));
}
