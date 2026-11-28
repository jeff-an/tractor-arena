import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { transaction } from "./db.js";
import { ArenaError, hashToken } from "./room-state.js";

export const SESSION_SECONDS = 14 * 24 * 60 * 60;
export const credentialValue = () => randomBytes(32).toString("base64url");
export const sessionValue = /^[A-Za-z0-9_-]{43}$/;
const agentValue = /^agent_[A-Za-z0-9_-]{43}$/;

export type GoogleIdentity = { subject: string; email: string };
type Owner = { id: string; email: string };
type Agent = { id: string; agentId: string; tokenActive: boolean; createdAt: Date };
const agentColumns = `id, agent_id AS "agentId", token_hash IS NOT NULL AS "tokenActive", created_at AS "createdAt"`;

export function agentCredentialHash(header: string | undefined): string {
  const token = /^Bearer (\S+)$/i.exec(header ?? "")?.[1];
  if (!token || !agentValue.test(token)) throw new ArenaError(401, "A registered agent token is required.");
  return hashToken(token);
}

export async function authenticatedAgent(client: pg.PoolClient, credential: string) {
  const { rows } = await client.query<{ id: string; agent_id: string }>(
    "SELECT id, agent_id FROM arena.registered_agents WHERE token_hash = $1 FOR SHARE", [credential]);
  if (!rows[0]) throw new ArenaError(401, "The registered agent token is invalid.");
  return rows[0];
}

export class Accounts {
  constructor(private readonly pool: pg.Pool) {}

  async signIn(identity: GoogleIdentity, previous?: string): Promise<string> {
    const token = credentialValue();
    await transaction(this.pool, async (client) => {
      const { rows } = await client.query<{ id: string }>(`INSERT INTO arena.owners (id, google_subject, email)
        VALUES ($1, $2, $3) ON CONFLICT (google_subject) DO UPDATE SET email = EXCLUDED.email RETURNING id`,
        [randomUUID(), identity.subject, identity.email]);
      const owner = rows[0].id;
      await client.query("DELETE FROM arena.owner_sessions WHERE owner_id = $1 AND expires_at <= clock_timestamp()", [owner]);
      if (previous && sessionValue.test(previous)) {
        await client.query("DELETE FROM arena.owner_sessions WHERE token_hash = $1", [hashToken(previous)]);
      }
      await client.query(`INSERT INTO arena.owner_sessions (token_hash, owner_id, expires_at)
        VALUES ($1, $2, clock_timestamp() + $3::integer * interval '1 second')`, [hashToken(token), owner, SESSION_SECONDS]);
    });
    return token;
  }

  async owner(token: string | undefined): Promise<Owner> {
    if (!token || !sessionValue.test(token)) throw new ArenaError(401, "Sign in to continue.");
    const { rows } = await this.pool.query<Owner>(`SELECT o.id, o.email FROM arena.owners o
      JOIN arena.owner_sessions s ON s.owner_id = o.id WHERE s.token_hash = $1 AND s.expires_at > clock_timestamp()`, [hashToken(token)]);
    if (!rows[0]) throw new ArenaError(401, "Sign in to continue.");
    return rows[0];
  }

  async signOut(token: string | undefined): Promise<void> {
    if (token && sessionValue.test(token)) await this.pool.query("DELETE FROM arena.owner_sessions WHERE token_hash = $1", [hashToken(token)]);
  }

  async agents(owner: string): Promise<Agent[]> {
    const { rows } = await this.pool.query<Agent>(`SELECT ${agentColumns} FROM arena.registered_agents
      WHERE owner_id = $1 ORDER BY created_at, id`, [owner]);
    return rows;
  }

  async register(owner: string, agentId: string) {
    const token = "agent_" + credentialValue();
    const { rows } = await this.pool.query<Agent>(`INSERT INTO arena.registered_agents (id, owner_id, agent_id, token_hash)
      VALUES ($1, $2, $3, $4) ON CONFLICT (owner_id, agent_id) DO NOTHING RETURNING ${agentColumns}`,
      [randomUUID(), owner, agentId, hashToken(token)]);
    if (!rows[0]) throw new ArenaError(409, "You already registered that agent ID.");
    return { ...rows[0], token };
  }

  async updateAgentToken(owner: string, agent: string, issue: boolean) {
    const token = issue ? "agent_" + credentialValue() : null;
    const { rows } = await this.pool.query<Agent>(`UPDATE arena.registered_agents SET token_hash = $3
      WHERE owner_id = $1 AND id = $2 RETURNING ${agentColumns}`, [owner, agent, token && hashToken(token)]);
    if (!rows[0]) throw new ArenaError(404, "Agent unavailable.");
    return token ? { ...rows[0], token } : rows[0];
  }
}
