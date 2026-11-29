import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("the ranked runner retries an interrupted response with the original queue request", { timeout: 10_000 }, async () => {
  const roomId = randomUUID();
  const queueId = randomUUID();
  const agentToken = "agent_" + "a".repeat(43);
  const seatToken = "ranked_" + "b".repeat(43);
  const requests: { path: string | undefined; credential: string | undefined; body: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, credential: req.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
    if (requests.length === 1) {
      res.writeHead(200, { "content-type": "application/json", "content-length": 40, connection: "close" });
      res.end("{");
    } else if (req.url === "/v1/ranked/queue") {
      res.end(JSON.stringify({ status: "matched", mode: "quick", roomId, seatToken }));
    } else {
      res.end(JSON.stringify({ status: "finished", version: 8, game: null }));
    }
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ARENA_")));
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../src/runner.js", import.meta.url))], {
      env: { ...env, ARENA_URL: "http://127.0.0.1:" + address.port, ARENA_RANKED_MODE: "quick",
        ARENA_QUEUE_ID: queueId, ARENA_AGENT_TOKEN: agentToken },
      timeout: 5_000,
    });
    assert.equal(JSON.parse(stdout).roomId, roomId);
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(requests[0].path, "/v1/ranked/queue");
    assert.equal(requests[0].credential, "Bearer " + agentToken);
    assert.deepEqual(JSON.parse(requests[0].body), { queueId, mode: "quick", agentVersion: "reference-v1" });
    assert.match(requests[2].path!, new RegExp("/v1/rooms/" + roomId + "/state"));
    assert.equal(requests[2].credential, "Bearer " + seatToken);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
