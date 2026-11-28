import { runner } from "node-pg-migrate";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { dbConfig } from "./db.js";

const client = new pg.Client({ ...dbConfig(), statement_timeout: 30_000 });
try {
  await client.connect();
  await client.query("SET ROLE arena_owner");
  await runner({
    dbClient: client,
    dir: fileURLToPath(new URL("../../migrations", import.meta.url)),
    direction: "up",
    schema: "arena",
    migrationsSchema: "arena_migrations",
    migrationsTable: "applied",
    singleTransaction: true,
  });
} finally {
  await client.end();
}
