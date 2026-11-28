-- Up Migration
CREATE TABLE arena.owners (
    id uuid PRIMARY KEY,
    google_subject text NOT NULL UNIQUE,
    email text NOT NULL
);

CREATE TABLE arena.owner_sessions (
    token_hash text PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES arena.owners(id),
    expires_at timestamptz NOT NULL
);
CREATE INDEX owner_sessions_by_owner ON arena.owner_sessions (owner_id);

CREATE TABLE arena.registered_agents (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES arena.owners(id),
    agent_id text NOT NULL,
    token_hash text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (owner_id, agent_id)
);

ALTER TABLE arena.seats ADD COLUMN registered_agent_id uuid REFERENCES arena.registered_agents(id);
