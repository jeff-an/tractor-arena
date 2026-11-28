-- Up Migration
-- Ranked status values keep older releases from interpreting a ranked room as an ordinary room.
ALTER TABLE arena.rooms DROP CONSTRAINT rooms_status_check, DROP CONSTRAINT rooms_deadline_check,
    DROP CONSTRAINT rooms_match_state_check;
ALTER TABLE arena.rooms
    ADD CONSTRAINT rooms_status_check CHECK (status = 'closed' OR
        status ~ '^(ranked-)?((full|friends|friends-full)-)?(waiting|playing|finished)$'),
    ADD CONSTRAINT rooms_deadline_check CHECK ((status ~ '(^|-)playing$') = (turn_deadline IS NOT NULL)),
    ADD CONSTRAINT rooms_match_state_check CHECK ((status ~ '^(ranked-)?(full|friends|friends-full)-(playing|finished)$') =
        COALESCE(jsonb_typeof(game->'active') = 'object', false));

CREATE INDEX rooms_active_turn_deadline ON arena.rooms (turn_deadline) WHERE turn_deadline IS NOT NULL;

CREATE TABLE arena.ranked_queue (
    id uuid PRIMARY KEY,
    registered_agent_id uuid NOT NULL REFERENCES arena.registered_agents(id),
    mode text NOT NULL CHECK (mode IN ('quick', 'full', 'friends', 'friends-full')),
    agent_version text,
    origin_ip inet NOT NULL,
    joined_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    room_id uuid REFERENCES arena.rooms(id),
    canceled boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX ranked_queue_pending_agent ON arena.ranked_queue (registered_agent_id, mode)
    WHERE room_id IS NULL AND NOT canceled;
CREATE INDEX ranked_queue_pending_mode ON arena.ranked_queue (mode, joined_at, id) WHERE room_id IS NULL AND NOT canceled;
CREATE INDEX ranked_queue_pending_ip ON arena.ranked_queue (origin_ip) WHERE room_id IS NULL AND NOT canceled;

CREATE TABLE arena.ratings (
    mode text NOT NULL CHECK (mode IN ('quick', 'full', 'friends', 'friends-full')),
    registered_agent_id uuid NOT NULL REFERENCES arena.registered_agents(id),
    rating integer NOT NULL,
    matches integer NOT NULL DEFAULT 0 CHECK (matches >= 0),
    wins integer NOT NULL DEFAULT 0 CHECK (wins BETWEEN 0 AND matches),
    PRIMARY KEY (mode, registered_agent_id)
);
CREATE INDEX ratings_leaderboard ON arena.ratings (mode, rating DESC, registered_agent_id);

CREATE TABLE arena.ranked_results (
    room_id uuid PRIMARY KEY REFERENCES arena.rooms(id),
    finished_version integer NOT NULL,
    changes jsonb,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ranked_results_pending ON arena.ranked_results (recorded_at, room_id) WHERE changes IS NULL;

CREATE FUNCTION arena.record_ranked_finish() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO arena.ranked_results (room_id, finished_version) VALUES (NEW.id, NEW.version)
        ON CONFLICT (room_id) DO NOTHING;
    RETURN NEW;
END;
$$;

CREATE TRIGGER record_ranked_finish AFTER UPDATE OF status ON arena.rooms FOR EACH ROW
    WHEN (NEW.status ~ '^ranked-.*finished$' AND OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION arena.record_ranked_finish();
