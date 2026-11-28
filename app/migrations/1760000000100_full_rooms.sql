-- Up Migration
-- Quick-only workers select status = 'playing', so use distinct statuses for full rooms.
ALTER TABLE arena.rooms DROP CONSTRAINT rooms_status_check, DROP CONSTRAINT rooms_check1;
ALTER TABLE arena.rooms
    ADD CONSTRAINT rooms_status_check
        CHECK (status IN ('waiting', 'playing', 'finished', 'closed',
                          'full-waiting', 'full-playing', 'full-finished')),
    ADD CONSTRAINT rooms_deadline_check
        CHECK ((status IN ('playing', 'full-playing')) = (turn_deadline IS NOT NULL)),
    ADD CONSTRAINT rooms_full_state_check
        CHECK ((status IN ('full-playing', 'full-finished')) =
               COALESCE(jsonb_typeof(game->'active') = 'object', false));

CREATE INDEX rooms_full_turn_deadline ON arena.rooms (turn_deadline) WHERE status = 'full-playing';

ALTER TABLE arena.seats DROP CONSTRAINT seats_chips_check;
ALTER TABLE arena.seats ADD CONSTRAINT seats_chips_check CHECK (chips BETWEEN 0 AND 3);
