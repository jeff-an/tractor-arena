import type { IncomingMessage, ServerResponse } from "node:http";
import { ArenaError } from "./room-state.js";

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
