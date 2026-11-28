import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";

export async function startLocalServer(signingKey: Buffer, entrypoint = resolve("dist/src/server.js"), publicOrigin = "") {
  refreshTestRedisUrl();
  const server = spawn(process.execPath, [entrypoint], {
    env: { ...process.env, ARENA_SIGNING_KEY_FILE: "", ARENA_SIGNING_KEY: signingKey.toString("hex"),
      PORT: "0", HOST: "127.0.0.1", ARENA_TRUST_PROXY: "0", ARENA_PUBLIC_URL: publicOrigin },
    stdio: ["ignore", "pipe", "inherit"],
  });
  async function stop() {
    if (server.pid === undefined || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    const [code] = await exited;
    if (code !== 0) throw new Error("The local arena did not shut down cleanly.");
  }
  try {
    const base = await new Promise<string>((ready, reject) => {
      const timer = setTimeout(() => reject(new Error("Server startup timed out.")), 5000);
      server.once("exit", (code) => { clearTimeout(timer); reject(new Error("Server exited " + code)); });
      server.once("error", (error) => { clearTimeout(timer); reject(error); });
      let output = "";
      server.stdout.on("data", (data: Buffer) => {
        output += data.toString();
        const match = /listening on (\d+)/.exec(output);
        if (match) {
          clearTimeout(timer);
          ready("http://127.0.0.1:" + match[1]);
        }
      });
    });
    return { base, stop };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}

export function refreshTestRedisUrl(): void {
  const container = process.env.ARENA_TEST_REDIS_CONTAINER;
  if (!container) return;
  if (!/^tractor-arena-redis-test-[a-f0-9]{16}$/.test(container)) throw new Error("Expected a disposable Redis container.");
  // A restart can reassign the published port for a running test suite.
  const address = execFileSync("docker", ["port", container, "6379/tcp"], { encoding: "utf8", timeout: 5000 }).trim();
  if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error("Expected the disposable Redis port on loopback.");
  process.env.ARENA_REDIS_URL = "redis://" + address;
}
