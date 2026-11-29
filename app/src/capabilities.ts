import { createHmac, timingSafeEqual } from "node:crypto";
import { ArenaError, isBattle, isRanked, modeOf } from "./room-state.js";
import type { Room, RoomMode } from "./room-state.js";

export type RoomCapability = "" | "full" | "friends" | "ranked" | "battle";
export const OPAQUE_ROOM_TOKEN = /^(?:(?:full|friends|ranked|battle)_)?[A-Za-z0-9_-]{43}$/;

export function capabilityOf(room: Room): RoomCapability {
  return isBattle(room) ? "battle" : isRanked(room) ? "ranked" : capabilityForMode(modeOf(room));
}

export function capabilityForMode(mode: RoomMode): RoomCapability {
  return mode.startsWith("friends") ? "friends" : mode === "full" ? "full" : "";
}

export function capabilityFromToken(token: string): RoomCapability {
  if (token.length === 50 && token.startsWith("battle_")) return "battle";
  if (token.length === 51 && token.startsWith("friends_")) return "friends";
  if (token.length === 50 && token.startsWith("ranked_")) return "ranked";
  return token.length === 48 && token.startsWith("full_") ? "full" : "";
}

export function roomToken(key: Buffer, purpose: "view" | "seat" | "invite", kind: RoomCapability, ...values: string[]): string {
  const hash = createHmac("sha256", key).update(JSON.stringify([kind ? kind + "-" + purpose : purpose, ...values]));
  return (kind ? kind + "_" : "") + hash.digest("base64url");
}

export function battleSetupToken(key: Buffer, id: string, expires: number): string {
  const claim = id + "." + expires;
  const signature = createHmac("sha256", key).update("battle-setup:" + claim).digest("base64url");
  return claim + "." + signature;
}

export function requireBattleSetup(key: Buffer, token: string): string {
  const match = /^([a-f0-9-]{36})\.(\d{13})\.[A-Za-z0-9_-]{43}$/.exec(token);
  if (match && Number(match[2]) > Date.now() &&
      timingSafeEqual(Buffer.from(token), Buffer.from(battleSetupToken(key, match[1], Number(match[2]))))) return match[1];
  throw new ArenaError(403, "This battle setup link is invalid or expired.");
}
