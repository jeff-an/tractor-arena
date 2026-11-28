import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Accounts } from "../src/accounts.js";
import { makePool } from "../src/db.js";
import { googleSignIn } from "../src/google-sign-in.js";
import { json } from "../src/http.js";
import { OwnerRoutes } from "../src/owner-routes.js";
import { ArenaError, hashToken } from "../src/room-state.js";
import { ArenaStore } from "../src/store.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
const publicOrigin = "https://arena.example.test";
const clientId = "arena-fixture.apps.googleusercontent.com";
const fixtureSecret = "isolated-google-client-secret";
type Agent = { id: string; agentId: string; tokenActive: boolean; token: string };
type Joined = { roomId: string; seatToken: string; watchUrl: string };

test("verified owners manage agent tokens and registered seats survive rotation and rollback", { skip: !testDb, timeout: 45_000 }, async () => {
  assert.equal(new URL(testDb!).hostname, "127.0.0.1");
  process.env.DATABASE_URL = testDb;
  const key = randomBytes(32);
  const pool = makePool();
  const accounts = new Accounts(pool);
  const store = new ArenaStore(pool, key);
  const directory = await mkdtemp(join(tmpdir(), "arena-google-test-"));
  const originalFetch = globalThis.fetch;
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const exchanges = new Map<string, { nonce: string; challenge: string; claims: Record<string, unknown> }>();
  let arena: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let ownerHttp: ReturnType<typeof createServer> | undefined;
  let roomId: string | undefined;

  const jsonToken = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
  function signedIdToken(claims: Record<string, unknown>) {
    const message = jsonToken({ alg: "RS256", kid: "arena-test-key", typ: "JWT" }) + "." + jsonToken(claims);
    return message + "." + sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url");
  }
  function cookie(response: Response, name: string): string {
    const value = response.headers.getSetCookie().find((entry) => entry.startsWith(name + "="));
    assert.ok(value);
    assert.ok(value.includes("Secure; HttpOnly; SameSite=Lax") && value.includes("Path=/"));
    return value.split(";")[0];
  }

  try {
    const filename = join(directory, "credentials");
    const idFilename = join(directory, "client-id");
    await writeFile(filename, fixtureSecret, { mode: 0o600 });
    await writeFile(idFilename, clientId, { mode: 0o600 });
    process.env.ARENA_GOOGLE_CLIENT_ID_FILE = idFilename;
    process.env.ARENA_GOOGLE_CLIENT_SECRET_FILE = filename;
    const provider = googleSignIn(publicOrigin)!;
    delete process.env.ARENA_GOOGLE_CLIENT_ID_FILE;
    delete process.env.ARENA_GOOGLE_CLIENT_SECRET_FILE;
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        const form = init?.body as URLSearchParams;
        assert.equal(form.get("client_secret"), fixtureSecret);
        assert.equal(form.get("client_id"), clientId);
        assert.equal(form.get("redirect_uri"), publicOrigin + "/v1/auth/google/callback");
        assert.equal(form.get("grant_type"), "authorization_code");
        const code = form.get("code")!;
        const grant = exchanges.get(code);
        if (!grant) return Response.json({ error: "invalid_grant" }, { status: 400 });
        exchanges.delete(code);
        assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), grant.challenge);
        const now = Math.floor(Date.now() / 1000);
        let signed = signedIdToken({ iss: "https://accounts.google.com", aud: clientId, sub: "owner-a", email: "a@example.test",
          email_verified: true, nonce: grant.nonce, iat: now, exp: now + 300, ...grant.claims });
        if (code === "signature") {
          const offset = signed.lastIndexOf(".") + 1;
          signed = signed.slice(0, offset) + (signed[offset] === "a" ? "b" : "a") + signed.slice(offset + 1);
        }
        return Response.json({ id_token: signed, access_token: "google-fixture-access-token" });
      }
      if (url === "https://www.googleapis.com/oauth2/v1/certs") {
        return Response.json({ "arena-test-key": publicKey.export({ type: "spki", format: "pem" }) },
          { headers: { "cache-control": "max-age=120" } });
      }
      if (new URL(url).hostname !== "127.0.0.1") throw new Error("Unexpected external request in isolated test.");
      return originalFetch(input, init);
    };

    const ownerRoutes = new OwnerRoutes(accounts, key, publicOrigin, provider);
    ownerHttp = createServer((req, res) => {
      void ownerRoutes.handle(req, res, new URL(req.url!, publicOrigin)).then((handled) => {
        if (!handled) json(res, 404, { error: "Unknown route" });
      }).catch((error: unknown) => {
        json(res, error instanceof ArenaError ? error.status : 500, { error: error instanceof Error ? error.message : "Unexpected error" });
      });
    });
    ownerHttp.listen(0, "127.0.0.1");
    await once(ownerHttp, "listening");
    const ownerApi = "http://127.0.0.1:" + (ownerHttp.address() as AddressInfo).port;

    async function attempt(code: string, claims: Record<string, unknown> = {}) {
      const start = await fetch(ownerApi + "/v1/auth/google/start", { redirect: "manual" });
      assert.equal(start.status, 303);
      const provider = new URL(start.headers.get("location")!);
      assert.equal(provider.origin, "https://accounts.google.com");
      assert.equal(provider.searchParams.get("scope"), "openid email");
      assert.equal(provider.searchParams.get("code_challenge_method"), "S256");
      const state = provider.searchParams.get("state")!;
      exchanges.set(code, { nonce: provider.searchParams.get("nonce")!, challenge: provider.searchParams.get("code_challenge")!, claims });
      const browser = cookie(start, "__Host-arena_login");
      const callback = (session = "", callbackState = state, flow = browser) => fetch(
        ownerApi + "/v1/auth/google/callback?" + new URLSearchParams({ state: callbackState, code }),
        { redirect: "manual", headers: { cookie: flow + (session ? "; " + session : "") } });
      return { callback, browser, state };
    }

    const first = await attempt("owner-a");
    assert.equal((await first.callback("", "wrong-state")).status, 401);
    const last = first.browser.at(-1);
    assert.equal((await first.callback("", first.state, first.browser.slice(0, -1) + (last === "a" ? "b" : "a"))).status, 401);
    for (const [code, claims] of Object.entries({ signature: {}, nonce: { nonce: "wrong" }, audience: { aud: "other" },
      expired: { exp: 1 }, issuer: { iss: "https://other.example.test" }, email: { email_verified: false } })) {
      assert.equal((await (await attempt(code, claims)).callback()).status, 401);
    }
    const signedIn = await first.callback();
    assert.equal(signedIn.status, 303);
    assert.equal(signedIn.headers.get("location"), "/v1/account");
    const ownerA = cookie(signedIn, "__Host-arena_session");
    assert.equal((await first.callback()).status, 401);
    const ownerB = cookie(await (await attempt("owner-b", { sub: "owner-b", email: "b@example.test" })).callback(), "__Host-arena_session");

    async function account<T>(path: string, session: string, options: { method?: string; data?: object; origin?: string; status?: number } = {}): Promise<T> {
      const headers = new Headers({ cookie: session, origin: options.origin ?? publicOrigin });
      if (options.data) headers.set("content-type", "application/json");
      const response = await fetch(ownerApi + "/v1/account" + path, { headers,
        method: options.method ?? "GET", body: options.data ? JSON.stringify(options.data) : undefined });
      const result = await response.json();
      assert.equal(response.status, options.status ?? 200);
      return result as T;
    }

    const who = await account<{ id: string; email: string }>("", ownerA);
    assert.equal(who.email, "a@example.test");
    await account("/agents", ownerA, { method: "POST", data: { agentId: "agent-test" }, origin: "https://other.example.test", status: 403 });
    const registration = { method: "POST", data: { agentId: "agent-test" }, status: 201 };
    const agentA = await account<Agent>("/agents", ownerA, registration);
    const agentB = await account<Agent>("/agents", ownerB, registration);
    assert.notEqual(agentA.id, agentB.id);
    await account("/agents", ownerA, { ...registration, status: 409 });
    const listed = await account<{ agents: Agent[] }>("/agents", ownerA);
    assert.deepEqual(listed.agents.map(({ id }) => id), [agentA.id]);
    assert.ok(!("token" in listed.agents[0]));
    const tokenPath = "/agents/" + agentA.id + "/token";
    await account(tokenPath, ownerB, { method: "POST", status: 404 });

    const room = await store.createInvite();
    roomId = room.roomId;
    arena = await startLocalServer(key);
    const liveProfile = await fetch(arena.base + "/v1/account", { headers: { cookie: ownerA } });
    assert.equal(liveProfile.status, 200);
    assert.deepEqual(await liveProfile.json(), who);
    const joinBody = { invite: room.invite, joinId: randomUUID(), agentId: agentA.agentId, agentVersion: "agent-supplied-v1" };
    async function joinRoom(token: string | undefined, path: string, status: number, data = joinBody) {
      const response = await fetch(arena!.base + "/v1/rooms/" + path, { method: "POST", headers: {
        "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}),
      }, body: JSON.stringify(data) });
      assert.equal(response.status, status);
      return await response.json() as Joined;
    }
    await joinRoom(undefined, "registered-join", 401);
    await joinRoom(agentA.token, "registered-join", 403, { ...joinBody, agentId: "different" });
    const seat = await joinRoom(agentA.token, "registered-join", 200);
    await joinRoom(seat.seatToken, "registered-join", 401);
    const rejectedSeat = await fetch(arena.base + "/v1/rooms/" + room.roomId + "/state", { headers: { authorization: "Bearer " + agentA.token } });
    assert.equal(rejectedSeat.status, 401);
    await joinRoom(agentB.token, "registered-join", 409);
    await joinRoom(undefined, "join", 409);
    await joinRoom(undefined, "join", 200, { ...joinBody, joinId: randomUUID() });
    const persisted = await pool.query("SELECT registered_agent_id, agent_version FROM arena.seats WHERE room_id = $1 ORDER BY slot", [room.roomId]);
    assert.deepEqual(persisted.rows.map(({ registered_agent_id }) => registered_agent_id), [agentA.id, null]);
    assert.equal(persisted.rows[0].agent_version, joinBody.agentVersion);
    const credential = await pool.query("SELECT token_hash FROM arena.registered_agents WHERE id = $1", [agentA.id]);
    assert.equal(credential.rows[0].token_hash, hashToken(agentA.token));

    const rotated = await account<Agent>(tokenPath, ownerA, { method: "POST" });
    await joinRoom(agentA.token, "registered-join", 401);
    assert.deepEqual(await joinRoom(rotated.token, "registered-join", 200), seat);
    if (process.env.ARENA_TEST_PREVIOUS_SERVER) {
      const previous = await startLocalServer(key, process.env.ARENA_TEST_PREVIOUS_SERVER);
      try {
        const response = await fetch(previous.base + "/v1/rooms/registered-join", { method: "POST", headers: {
          "content-type": "application/json", authorization: "Bearer " + rotated.token,
        }, body: JSON.stringify(joinBody) });
        if (response.status === 200) assert.deepEqual(await response.json(), seat);
        else assert.equal(response.status, 404);
        const state = await fetch(previous.base + "/v1/rooms/" + seat.roomId + "/state", { headers: { authorization: "Bearer " + seat.seatToken } });
        assert.equal(state.status, 200);
      } finally {
        await previous.stop();
      }
    }
    const revoked = await account<Agent>(tokenPath, ownerA, { method: "DELETE" });
    assert.equal(revoked.tokenActive, false);
    await joinRoom(rotated.token, "registered-join", 401);
    const state = await fetch(arena.base + "/v1/rooms/" + room.roomId + "/state", { headers: { authorization: "Bearer " + seat.seatToken } });
    assert.equal(state.status, 200);

    const again = cookie(await (await attempt("owner-a-again", { email: "a-new@example.test" })).callback(ownerA), "__Host-arena_session");
    assert.deepEqual(await account("", again), { id: who.id, email: "a-new@example.test" });
    await account("", ownerA, { status: 401 });
    await account("/logout", again, { method: "POST" });
    await account("", again, { status: 401 });
    await pool.query("UPDATE arena.owner_sessions SET expires_at = clock_timestamp() - interval '1 second' WHERE token_hash = $1",
      [hashToken(ownerB.split("=")[1])]);
    await account("", ownerB, { status: 401 });
  } finally {
    globalThis.fetch = originalFetch;
    await arena?.stop();
    if (ownerHttp) await new Promise<void>((resolve) => ownerHttp!.close(() => resolve()));
    if (roomId) await store.revokeInvite(roomId);
    await pool.end();
    await rm(directory, { recursive: true, force: true });
  }
});
