import { makePool, signingKey } from "./db.js";
import { ArenaStore } from "./store.js";

const pool = makePool();
try {
  const store = new ArenaStore(pool, signingKey());
  const [operation, id] = process.argv.slice(2);
  if (operation === "invite" && (!id || id === "full")) {
    console.log(JSON.stringify(await store.createInvite(id === "full" ? "full" : "quick")));
  } else if (operation === "export" && id) {
    console.log(JSON.stringify(await store.exportMatch(id)));
  } else if (operation === "revoke" && id) {
    if (!await store.revokeInvite(id)) throw new Error("No open room found.");
  } else {
    throw new Error("Use invite [full], export <room-id>, or revoke <room-id>.");
  }
} finally {
  await pool.end();
}
