import type { IncomingMessage, ServerResponse } from "node:http";
import { ArenaError } from "./room-state.js";
import type { Action } from "./room-state.js";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
export function json(res: ServerResponse, status: number, value: unknown): void {
  if (res.destroyed) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(value));
}

export function validateString(value: unknown, pattern: RegExp, name: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new ArenaError(400, name + " is invalid.");
  return value;
}

export async function rawBody(req: IncomingMessage, maximum: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > maximum) throw new ArenaError(413, "Request body is too large.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new ArenaError(415, "Send application/json.");
  }
  const bytes = await rawBody(req, 8192);
  let result: unknown;
  try {
    result = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ArenaError(400, "Invalid JSON.");
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new ArenaError(400, "Send a JSON object.");
  return result as Record<string, unknown>;
}

export function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ArenaError(400, name + " is invalid.");
  }
  return value;
}

const FRIEND_FACE = /^(?:[2-9JQKA]|10)[CDHS]$/;

export function parseAction(input: Record<string, unknown>): Action {
  const submissionId = validateString(input.submissionId, UUID, "submissionId").toLowerCase();
  const turnVersion = integer(input.turnVersion, 1, 2_147_483_647, "turnVersion");
  if (input.type === "extend" || input.type === "pass") {
    return { submissionId, turnVersion, type: input.type };
  } else if (input.type === "rule") {
    return { submissionId, turnVersion, type: input.type,
      option: integer(input.option, 0, 32, "option") };
  } else if (input.type === "call-friend" && (input.occurrence === 1 || input.occurrence === 2)) {
    return { submissionId, turnVersion, type: input.type,
      face: validateString(input.face, FRIEND_FACE, "face"), occurrence: input.occurrence };
  } else if ((input.type === "play" || input.type === "declare") && Array.isArray(input.cards) &&
    input.cards.length > 0 && input.cards.length <= (input.type === "declare" ? 2 : 33)) {
    const cards = input.cards.map((card) => integer(card, 0, 107, "card")).sort((a, b) => a - b);
    return { submissionId, turnVersion, type: input.type, cards };
  } else {
    throw new ArenaError(400, "Specify a valid play, extend, declare, pass, call-friend, or rule action.");
  }
}
