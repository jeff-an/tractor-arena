-- Up Migration
CREATE TABLE arena.credit_topups (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES arena.owners(id),
  cents integer NOT NULL CHECK (cents IN (2500, 5000, 10000)),
  stripe_session text UNIQUE,
  payment_intent text UNIQUE,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX credit_topups_owner ON arena.credit_topups(owner_id, created_at);

CREATE TABLE arena.credit_reversals (
  payment_intent text PRIMARY KEY,
  refunded_cents integer NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  disputed_cents integer NOT NULL DEFAULT 0 CHECK (disputed_cents >= 0),
  dispute_closed boolean NOT NULL DEFAULT false
);

CREATE TABLE arena.practice_games (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES arena.owners(id),
  agent_id uuid REFERENCES arena.registered_agents(id) ON DELETE RESTRICT,
  runner_version text,
  invite_hash text UNIQUE,
  join_hash text,
  model text,
  state jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  connected boolean NOT NULL,
  canceled boolean NOT NULL DEFAULT false,
  problem text,
  bot_ready boolean NOT NULL DEFAULT false,
  claim_id uuid,
  claim_until timestamptz,
  reserved_micros integer NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
  spent_micros integer NOT NULL DEFAULT 0 CHECK (spent_micros >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX practice_games_owner ON arena.practice_games(owner_id, created_at DESC);
CREATE INDEX practice_games_work ON arena.practice_games(updated_at)
  WHERE bot_ready OR claim_id IS NOT NULL;

CREATE TABLE arena.practice_receipts (
  game_id uuid NOT NULL REFERENCES arena.practice_games(id),
  submission_id uuid NOT NULL,
  fingerprint text NOT NULL,
  version integer NOT NULL,
  played integer[] NOT NULL,
  PRIMARY KEY (game_id, submission_id)
);
CREATE TABLE arena.practice_usage (
  claim_id uuid PRIMARY KEY,
  game_id uuid NOT NULL REFERENCES arena.practice_games(id),
  turn_version integer NOT NULL,
  provider_micros integer NOT NULL CHECK (provider_micros >= 0),
  charged_micros integer NOT NULL CHECK (charged_micros >= 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (game_id, turn_version)
);
