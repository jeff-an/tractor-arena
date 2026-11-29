import { randomUUID } from "node:crypto";
import { battleSetupToken } from "./capabilities.js";
import { readFileSync } from "node:fs";
import { addArchivedTurnCounts, publishModelBenchmark, refitModelRatings } from "./benchmark-store.js";
import { once } from "node:events";
import { makePool, signingKey } from "./db.js";
import { MatchMaintenance } from "./maintenance.js";
import { MaintenanceJournal } from "./maintenance-journal.js";
import { roomCache } from "./redis-cache.js";
import { ArenaStore } from "./store.js";

const [operation, id] = process.argv.slice(2);
if (operation === "battle-link" && !id) {
  const url = new URL("/lobbies", process.env.ARENA_PUBLIC_URL ?? "http://127.0.0.1:3000");
  const expiresAt = new Date(Date.now() + 3_600_000);
  url.hash = new URLSearchParams({ setup: battleSetupToken(signingKey(), randomUUID(), expiresAt.getTime()) }).toString();
  console.log(JSON.stringify({ setupUrl: url.href, expiresAt }));
} else {
  const pool = makePool();
  try {
    if (operation === "backfill-model-turn-counts" && !id) {
      console.log(JSON.stringify(await addArchivedTurnCounts(pool)));
    } else if (operation === "refit-model-ratings" && (!id || id === "--preview")) {
      console.log(JSON.stringify(await refitModelRatings(pool, id === "--preview")));
    } else if (operation === "publish-model-benchmark" && id) {
      const board = await publishModelBenchmark(pool, JSON.parse(readFileSync(id, "utf8")));
      console.log(JSON.stringify({ rounds: board?.rounds, entries: board?.entries }));
    } else if ((operation === "maintenance-start" || operation === "maintenance-replay") && !id) {
      const cache = roomCache();
      if (!cache) throw new Error("Configure Redis before running maintenance commands.");
      try {
        await cache.waitReady();
        const maintenance = new MatchMaintenance(pool, new MaintenanceJournal(cache));
        console.log(JSON.stringify(operation === "maintenance-start" ? await maintenance.start() : await maintenance.replay()));
      } finally {
        cache.close();
      }
    } else {
      const store = new ArenaStore(pool, signingKey());
      if ((operation === "invite" || operation === "invite-link") &&
          (id === undefined || id === "" || id === "quick" || id === "full" || id === "friends" || id === "friends-full")) {
        const url = operation === "invite-link"
          ? new URL("/lobby/", process.env.ARENA_PUBLIC_URL ?? "http://127.0.0.1:3000") : null;
        const invitation = await store.createInvite(id || "quick");
        if (url) {
          url.pathname += invitation.roomId;
          url.hash = new URLSearchParams({ invite: invitation.invite }).toString();
        }
        console.log(JSON.stringify(url ? { ...invitation, inviteUrl: url.href } : invitation));
      } else if (operation === "export" && id) {
        console.log(JSON.stringify(await store.exportMatch(id)));
      } else if (operation === "export-decisions" && id) {
        for await (const record of store.exportDecisions(id)) {
          if (!process.stdout.write(JSON.stringify(record) + "\n")) await once(process.stdout, "drain");
        }
      } else if (operation === "revoke" && id) {
        if (!await store.revokeInvite(id)) throw new Error("No open room found.");
      } else {
        throw new Error("Use battle-link, invite or invite-link [quick|full|friends|friends-full], export <room-id>, export-decisions <room-id>, revoke <room-id>, maintenance-start, maintenance-replay, publish-model-benchmark <record.json>, backfill-model-turn-counts, or refit-model-ratings [--preview].");
      }
    }
  } finally {
    await pool.end();
  }
}
