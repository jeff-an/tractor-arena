import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { credentialValue, SESSION_SECONDS, sessionValue } from "./accounts.js";
import type { Accounts } from "./accounts.js";
import { TOP_UP_CENTS } from "./credits.js";
import type { Credits } from "./credits.js";
import type { LoginAttempt, LoginProvider } from "./google-sign-in.js";
import { body, IDENTIFIER, json, UUID, validateString } from "./http.js";
import { readPassword, USERNAME } from "./passwords.js";
import { practiceMove, TABLE_LIMIT_MICROS } from "./practice.js";
import type { Practice } from "./practice.js";
import { ArenaError, MAX_BATTLE_GAMES, ROOM_MODES } from "./room-state.js";

import type { ArenaStore } from "./store.js";

const loginCookie = "__Host-arena_login";
const sessionCookie = "__Host-arena_session";
const loginSeconds = 600;

const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const prefix = name + "=";
  return req.headers.cookie?.split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length);
}

function redirect(res: ServerResponse, location: string, cookies: string[]): void {
  res.writeHead(303, { location, "set-cookie": cookies, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  res.end();
}

export class OwnerRoutes {
  constructor(private readonly accounts: Accounts, private readonly key: Buffer,
    private readonly origin: string, private readonly provider?: LoginProvider, private readonly practice?: Practice,
    private readonly credits?: Credits, private readonly lobbies?: ArenaStore) {}

  private sign(value: string): Buffer {
    return createHmac("sha256", this.key).update("arena-google-login:v1:").update(this.origin).update(":").update(value).digest();
  }

  private loginAttempt(req: IncomingMessage, state: string | null): LoginAttempt {
    const invalid = () => new ArenaError(401, "This sign-in attempt expired or could not be verified. Start again.");
    const parts = readCookie(req, loginCookie)?.split(".");
    if (!parts || parts.length !== 5) throw invalid();
    const [expected, verifier, nonce, timestamp, signature] = parts;
    if (![expected, verifier, nonce, signature].every((value) => sessionValue.test(value)) || !/^\d{13}$/.test(timestamp)) throw invalid();
    const expires = Number(timestamp);
    const value = parts.slice(0, 4).join(".");
    if (!timingSafeEqual(Buffer.from(this.sign(value).toString("base64url")), Buffer.from(signature)) ||
        expires <= Date.now() || state !== expected) throw invalid();
    return { state, verifier, nonce, expires };
  }

  private requireOrigin(req: IncomingMessage): void {
    if (!this.origin || req.headers.origin !== this.origin) throw new ArenaError(403, "The request origin is invalid.");
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL,
    sourceIp: () => string = () => req.socket.remoteAddress ?? ""): Promise<boolean> {
    const { pathname: path, searchParams } = url;
    if (req.method === "GET" && path === "/v1/auth/google/start" && this.provider) {
      const attempt = { state: credentialValue(), verifier: credentialValue(), nonce: credentialValue(), expires: Date.now() + loginSeconds * 1000 };
      const value = [attempt.state, attempt.verifier, attempt.nonce, attempt.expires].join(".");
      redirect(res, this.provider.authorize(attempt), [cookie(loginCookie, value + "." + this.sign(value).toString("base64url"), loginSeconds)]);
      return true;
    }
    if (req.method === "GET" && path === "/v1/auth/google/callback" && this.provider) {
      const clear = cookie(loginCookie, "", 0);
      res.setHeader("set-cookie", clear);
      const attempt = this.loginAttempt(req, searchParams.get("state"));
      const code = searchParams.get("code");
      if (!code || code.length > 2048 || searchParams.has("error")) throw new ArenaError(401, "Google sign-in was canceled or rejected.");
      const identity = await this.provider.exchange(code, attempt);
      const token = await this.accounts.signIn(identity, readCookie(req, sessionCookie));
      redirect(res, "/v1/account", [clear, cookie(sessionCookie, token, SESSION_SECONDS)]);
      return true;
    }
    if (req.method === "POST" && (path === "/v1/auth/register" || path === "/v1/auth/login")) {
      this.requireOrigin(req);
      const input = await body(req);
      const username = validateString(input.username, USERNAME, "username").toLowerCase();
      const password = readPassword(input.password);
      const previous = readCookie(req, sessionCookie);
      const signup = path === "/v1/auth/register";
      const token = signup ? await this.accounts.registerPassword(username, password, sourceIp(), previous)
        : await this.accounts.signInPassword(username, password, sourceIp(), previous);
      res.setHeader("set-cookie", cookie(sessionCookie, token, SESSION_SECONDS));
      json(res, signup ? 201 : 200, { username });
      return true;
    }
    if (path !== "/v1/account" && !path.startsWith("/v1/account/")) return false;
    const token = readCookie(req, sessionCookie);
    if (req.method === "POST" || req.method === "DELETE") this.requireOrigin(req);
    if (req.method === "POST" && path === "/v1/account/logout") {
      await this.accounts.signOut(token);
      res.setHeader("set-cookie", cookie(sessionCookie, "", 0));
      json(res, 200, { signedOut: true });
      return true;
    }
    const owner = await this.accounts.owner(token);
    if (req.method === "GET" && path === "/v1/account") json(res, 200, owner);
    else if (this.lobbies && await this.handleLobbies(req, res, path, owner.id)) return true;
    else if (path === "/v1/account/credits" && this.credits && this.practice && req.method === "GET") {
      json(res, 200, { balanceMicros: await this.credits.balance(owner.id), topUpCents: TOP_UP_CENTS,
        checkoutAvailable: this.credits.enabled && this.practice.hostedAvailable,
        models: this.practice.models, tableLimitMicros: TABLE_LIMIT_MICROS });
    } else if (path === "/v1/account/credits/checkout" && this.credits && this.practice && req.method === "POST") {
      if (!this.practice.hostedAvailable) throw new ArenaError(503, "Hosted opponents are unavailable.");
      const input = await body(req);
      const id = validateString(input.requestId, UUID, "requestId").toLowerCase();
      const amount = TOP_UP_CENTS.find(value => value === input.amountCents);
      if (amount === undefined) throw new ArenaError(400, "Choose a listed top-up amount.");
      json(res, 200, await this.credits.checkout(owner.id, id, amount));
    } else if (path === "/v1/account/practice" && this.practice && req.method === "GET") {
      json(res, 200, { tables: await this.practice.list(owner.id) });
    } else if (path === "/v1/account/practice/formats" && this.practice && req.method === "GET") {
      json(res, 200, { formats: ROOM_MODES });
    } else if ((path === "/v1/account/practice" || path === "/v1/account/practice/start") && this.practice && req.method === "POST") {
      const input = await body(req);
      const id = validateString(input.requestId, UUID, "requestId").toLowerCase();
      const agentId = input.agentId == null ? null : validateString(input.agentId, UUID, "agentId").toLowerCase();
      const model = input.model == null ? null : validateString(input.model, IDENTIFIER, "model");
      const format = path.endsWith("/start") ? ROOM_MODES.find(mode => mode === input.format) : undefined;
      if (path.endsWith("/start") && !format) throw new ArenaError(400, "Choose a game format.");
      json(res, 201, await this.practice.create(owner.id, id, agentId, model, format));
    } else if (this.practice && await this.handlePractice(req, res, path, owner.id)) return true;
    else if (path === "/v1/account/agents" && req.method === "GET") json(res, 200, { agents: await this.accounts.agents(owner.id) });
    else if (path === "/v1/account/agents" && req.method === "POST") {
      const input = await body(req);
      json(res, 201, await this.accounts.register(owner.id, validateString(input.agentId, IDENTIFIER, "agentId")));
    } else {
      const agent = /^\/v1\/account\/agents\/([^/]+)\/token$/.exec(path)?.[1];
      if (!agent || !UUID.test(agent) || (req.method !== "POST" && req.method !== "DELETE")) return false;
      json(res, 200, await this.accounts.updateAgentToken(owner.id, agent, req.method === "POST"));
    }
    return true;
  }

  private async handleLobbies(req: IncomingMessage, res: ServerResponse, path: string, owner: string) {
    const store = this.lobbies!;
    if (path === "/v1/account/lobbies" && req.method === "GET") {
      json(res, 200, { rooms: await store.ownedLobbies(owner) });
      return true;
    }
    if (path === "/v1/account/lobbies" && req.method === "POST") {
      const input = await body(req);
      const id = validateString(input.requestId, UUID, "requestId").toLowerCase();
      json(res, 201, await store.createOwnedLobby(owner, id));
      return true;
    }
    const match = /^\/v1\/account\/lobbies\/([^/]+)(\/rules)?$/.exec(path);
    if (!match || !UUID.test(match[1])) return false;
    const id = match[1].toLowerCase();
    if (!match[2] && req.method === "GET") json(res, 200, await store.ownedLobby(owner, id));
    else if (match[2] && req.method === "POST") {
      const input = await body(req);
      const mode = ROOM_MODES.find(mode => mode === input.mode);
      const games = input.games;
      if (!mode) throw new ArenaError(400, "Choose a game format.");
      if (typeof games !== "number" || !Number.isInteger(games) || games < 1 || games > MAX_BATTLE_GAMES) {
        throw new ArenaError(400, "Choose between one and five games.");
      }
      json(res, 200, await store.updateLobbyRules(owner, id, mode, games));
    } else return false;
    return true;
  }

  private async handlePractice(req: IncomingMessage, res: ServerResponse, path: string, owner: string) {
    const match = /^\/v1\/account\/practice\/([^/]+)(?:\/(moves|resume))?$/.exec(path);
    if (!match || !UUID.test(match[1])) return false;
    const id = match[1].toLowerCase();
    const operation = match[2];
    if (req.method === "GET" && !operation) json(res, 200, await this.practice!.view(owner, id));
    else if (req.method === "DELETE" && !operation) {
      await this.practice!.end(owner, id);
      json(res, 200, { ended: true });
    } else if (req.method === "POST" && operation === "moves") {
      json(res, 200, await this.practice!.move(id, { owner }, practiceMove(await body(req))));
    } else if (req.method === "POST" && operation === "resume") {
      await this.practice!.resume(owner, id);
      json(res, 200, { resumed: true });
    } else return false;
    return true;
  }
}
