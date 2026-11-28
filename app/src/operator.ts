import { once } from "node:events";
import { makePool, signingKey } from "./db.js";
import { MatchMaintenance } from "./maintenance.js";
import { MaintenanceJournal } from "./maintenance-journal.js";
import { roomCache } from "./redis-cache.js";
import { ArenaStore } from "./store.js";

const pool = makePool();
try {
  const [operation, id] = process.argv.slice(2);
  if ((operation === "maintenance-start" || operation === "maintenance-replay") && !id) {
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
    if (operation === "invite" && (id === undefined || id === "" || id === "full" || id === "friends" || id === "friends-full")) {
      console.log(JSON.stringify(await store.createInvite(id ? id : "quick")));
    } else if (operation === "export" && id) {
      console.log(JSON.stringify(await store.exportMatch(id)));
    } else if (operation === "export-decisions" && id) {
      for await (const record of store.exportDecisions(id)) {
        if (!process.stdout.write(JSON.stringify(record) + "\n")) await once(process.stdout, "drain");
      }
    } else if (operation === "revoke" && id) {
      if (!await store.revokeInvite(id)) throw new Error("No open room found.");
    } else {
      throw new Error("Use invite [full|friends|friends-full], export <room-id>, export-decisions <room-id>, revoke <room-id>, maintenance-start, or maintenance-replay.");
    }
  }
} finally {
  await pool.end();
}
