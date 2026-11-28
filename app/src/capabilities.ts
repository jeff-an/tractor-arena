import { createHmac } from "node:crypto";
import { isRanked, modeOf } from "./room-state.js";
import type { Room, RoomMode } from "./room-state.js";

export type RoomCapability = "" | "full" | "friends" | "ranked";
export const OPAQUE_ROOM_TOKEN = /^(?:(?:full|friends|ranked)_)?[A-Za-z0-9_-]{43}$/;

export function capabilityOf(room: Room): RoomCapability {
  return isRanked(room) ? "ranked" : capabilityForMode(modeOf(room));
}

export function capabilityForMode(mode: RoomMode): RoomCapability {
  return mode.startsWith("friends") ? "friends" : mode === "full" ? "full" : "";
}

export function capabilityFromToken(token: string): RoomCapability {
  if (token.length === 51 && token.startsWith("friends_")) return "friends";
  if (token.length === 50 && token.startsWith("ranked_")) return "ranked";
  return token.length === 48 && token.startsWith("full_") ? "full" : "";
}

export function roomToken(key: Buffer, purpose: "view" | "seat", kind: RoomCapability, ...values: string[]): string {
  const hash = createHmac("sha256", key).update(JSON.stringify([kind ? kind + "-" + purpose : purpose, ...values]));
  return (kind ? kind + "_" : "") + hash.digest("base64url");
}
