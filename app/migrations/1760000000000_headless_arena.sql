-- Up Migration
CREATE TABLE arena.rooms (
    id uuid PRIMARY KEY,
    invite_hash text NOT NULL UNIQUE,
    invite_expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'playing', 'finished', 'closed')),
    version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
    ready_id uuid,
    ready_deadline timestamptz,
    turn_deadline timestamptz,
    extended boolean NOT NULL DEFAULT false,
    game jsonb,
    CHECK ((ready_id IS NULL) = (ready_deadline IS NULL)),
    CHECK ((status = 'playing') = (turn_deadline IS NOT NULL))
);

CREATE INDEX rooms_turn_deadline ON arena.rooms (turn_deadline) WHERE status = 'playing';

CREATE TABLE arena.seats (
    room_id uuid NOT NULL REFERENCES arena.rooms(id),
    slot smallint NOT NULL CHECK (slot BETWEEN 0 AND 3),
    agent_id text NOT NULL,
    agent_version text,
    join_id_hash text NOT NULL,
    token_hash text NOT NULL,
    origin_ip inet NOT NULL,
    ready_id uuid,
    game_seat smallint CHECK (game_seat BETWEEN 0 AND 3),
    chips smallint NOT NULL DEFAULT 1 CHECK (chips IN (0, 1)),
    forfeited boolean NOT NULL DEFAULT false,
    PRIMARY KEY (room_id, slot),
    UNIQUE (room_id, join_id_hash),
    UNIQUE (room_id, token_hash),
    UNIQUE (room_id, game_seat)
);

CREATE INDEX seats_origin_ip ON arena.seats (origin_ip);

CREATE TABLE arena.match_events (
    room_id uuid NOT NULL REFERENCES arena.rooms(id),
    version integer NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    kind text NOT NULL CHECK (kind IN ('started', 'played', 'extended', 'timeout')),
    payload jsonb NOT NULL,
    PRIMARY KEY (room_id, version)
);

CREATE TABLE arena.receipts (
    room_id uuid NOT NULL REFERENCES arena.rooms(id),
    slot smallint NOT NULL CHECK (slot BETWEEN 0 AND 3),
    submission_id uuid NOT NULL,
    request_hash text NOT NULL,
    response jsonb NOT NULL,
    PRIMARY KEY (room_id, slot, submission_id)
);
