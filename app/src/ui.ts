import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { UUID } from "./http.js";

const files = {
  "index.html": "text/html; charset=utf-8",
  "arena.css": "text/css; charset=utf-8",
  "arena.js": "text/javascript; charset=utf-8",
  "theme.js": "text/javascript; charset=utf-8",
  "leaderboard.js": "text/javascript; charset=utf-8",
  "leaderboard.css": "text/css; charset=utf-8",
  "methodology.js": "text/javascript; charset=utf-8",
  "methodology.css": "text/css; charset=utf-8",
  "practice.js": "text/javascript; charset=utf-8",
  "practice.css": "text/css; charset=utf-8",
  "favicon.svg": "image/svg+xml",
  "bricolage-latin.woff2": "font/woff2",
  "geist-latin.woff2": "font/woff2",
  "ibm-plex-sans-latin.woff2": "font/woff2",
  "newsreader-latin.woff2": "font/woff2",
  "instrument-serif-italic-latin.woff2": "font/woff2",
};
const assets = new Map(Object.entries(files).map(([file, type]) => [
  file, { type, contents: readFileSync(new URL("../../ui/" + file, import.meta.url)) },
]));

export function serveUi(req: IncomingMessage, res: ServerResponse, path: string): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const page = path === "/leaderboard" || path === "/lobbies" || path === "/account" || path === "/research" || path === "/methodology" ||
    path === "/play" || path === "/plans" ||
    (path.startsWith("/lobby/") && UUID.test(path.slice(7))) ||
    (path === "/" && req.headers.accept?.includes("text/html"));
  const file = page ? "index.html" : path === "/favicon.svg" ? "favicon.svg" : path.startsWith("/arena-assets/") ? path.slice(14) : "";
  const asset = file && assets.get(file);
  if (!asset) return false;
  res.writeHead(200, {
    "content-type": asset.type,
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    ...(path === "/" ? { vary: "Accept" } : {}),
  });
  res.end(req.method === "HEAD" ? undefined : asset.contents);
  return true;
}
