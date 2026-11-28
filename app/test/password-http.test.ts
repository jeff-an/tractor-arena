import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { makePool } from "../src/db.js";
import { hashToken } from "../src/room-state.js";
import { startLocalServer } from "./local-server.js";

const testDb = process.env.ARENA_TEST_DATABASE_URL;
const origin = "https://arena.example.test";

test("password accounts can register agents and keep sessions and queue tickets across releases", {
  skip: !testDb, timeout: 45_000,
}, async () => {
  assert.equal(new URL(testDb!).hostname, "127.0.0.1");
  process.env.DATABASE_URL = testDb;
  process.env.ARENA_RANKED_ENABLED = "1";
  const key = randomBytes(32);
  const pool = makePool();
  let server = await startLocalServer(key, undefined, origin);
  const passphrase = "isolation fixture for tractor seats";
  const username = "Pilot-Owner-" + randomBytes(4).toString("hex");
  const credentials = { username, password: passphrase };

  function call(path: string, options: { data?: object; cookie?: string; token?: string; method?: string; origin?: string } = {}) {
    return fetch(server.base + path, { method: options.method ?? (options.data ? "POST" : "GET"),
      headers: { origin: options.origin ?? origin,
        ...(options.data ? { "content-type": "application/json" } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...(options.token ? { authorization: "Bearer " + options.token } : {}) },
      body: options.data ? JSON.stringify(options.data) : undefined, signal: AbortSignal.timeout(5000) });
  }
  function session(response: Response) {
    const value = response.headers.get("set-cookie");
    assert.match(value!, /^__Host-arena_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=1209600; Secure; HttpOnly; SameSite=Lax$/);
    return value!.split(";")[0];
  }

  try {
    assert.equal((await call("/v1/auth/google/start")).status, 404);
    assert.equal((await call("/v1/auth/register", { data: credentials, origin: "https://other.example.test" })).status, 403);
    assert.equal((await call("/v1/auth/register", { data: { ...credentials, password: "short" } })).status, 400);
    const signup = await call("/v1/auth/register", { data: { ...credentials, ownerId: "ignored", role: "ignored" } });
    assert.equal(signup.status, 201);
    assert.deepEqual(await signup.json(), { username: username.toLowerCase() });
    const cookie = session(signup);
    const conflict = await call("/v1/auth/register", { data: { ...credentials, username: username.toLowerCase() } });
    assert.equal(conflict.status, 409);
    const wrongUser = await call("/v1/auth/login", { data: { ...credentials, username: "unknown-" + username } });
    const wrongPassword = await call("/v1/auth/login", { data: { ...credentials, password: passphrase + " wrong" } });
    assert.equal(wrongUser.status, 401);
    assert.equal(wrongPassword.status, 401);
    assert.deepEqual(await wrongUser.json(), await wrongPassword.json());
    assert.equal(wrongPassword.headers.get("set-cookie"), null);

    const login = await call("/v1/auth/login", { data: { ...credentials, username: username.toUpperCase() }, cookie });
    assert.equal(login.status, 200);
    const current = session(login);
    assert.notEqual(current, cookie);
    assert.equal((await call("/v1/account", { cookie })).status, 401);
    const profile = await (await call("/v1/account", { cookie: current })).json() as { id: string; username: string };
    assert.deepEqual(profile, { id: profile.id, username: username.toLowerCase() });
    const hashes = await pool.query(`SELECT salt, digest FROM arena.owner_passwords WHERE owner_id = $1`, [profile.id]);
    assert.ok(Buffer.isBuffer(hashes.rows[0].salt) && hashes.rows[0].salt.length === 16);
    assert.ok(Buffer.isBuffer(hashes.rows[0].digest) && hashes.rows[0].digest.length === 32);
    const stored = await pool.query("SELECT token_hash FROM arena.owner_sessions WHERE owner_id = $1", [profile.id]);
    assert.deepEqual(stored.rows, [{ token_hash: hashToken(current.split("=")[1]) }]);

    const registered = await call("/v1/account/agents", { data: { agentId: "password-smoke-fixture" }, cookie: current });
    assert.equal(registered.status, 201);
    const agent = await registered.json() as { id: string; token: string };
    const queueId = randomUUID();
    const queue = await call("/v1/ranked/queue", { data: { queueId, mode: "quick" }, token: agent.token });
    assert.equal(queue.status, 200);
    const ticket = await queue.json();
    assert.equal(ticket.status, "queued");

    await server.stop();
    const previous = process.env.ARENA_TEST_PREVIOUS_SERVER;
    server = await startLocalServer(key, previous, origin);
    assert.equal((await call("/v1/account", { cookie: current })).status, 200);
    const legacyAgents = await (await call("/v1/account/agents", { cookie: current })).json();
    assert.deepEqual(legacyAgents.agents.map(({ id }: { id: string }) => id), [agent.id]);
    assert.deepEqual(await (await call("/v1/ranked/queue/" + queueId, { token: agent.token })).json(), ticket);
    await server.stop();
    server = await startLocalServer(key, undefined, origin);
    const cancelled = await call("/v1/ranked/queue/" + queueId, { token: agent.token, method: "DELETE" });
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).status, "canceled");

    for (let attempt = 0; attempt < 6; attempt++) {
      const incorrect = await call("/v1/auth/login", { data: { ...credentials, password: passphrase + " wrong" } });
      assert.equal(incorrect.status, 401);
    }
    assert.equal((await call("/v1/auth/login", { data: credentials })).status, 429);
    await pool.query("UPDATE arena.password_attempts SET expires_at = clock_timestamp() - interval '1 second'");
    assert.equal((await call("/v1/auth/login", { data: credentials, cookie: current })).status, 200);
    assert.equal((await call("/v1/account", { cookie: current })).status, 401);
  } finally {
    await server.stop();
    await pool.end();
  }
});
