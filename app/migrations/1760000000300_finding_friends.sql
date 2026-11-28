-- Up Migration
-- Older servers only schedule turns for the two existing status families.
ALTER TABLE arena.rooms DROP CONSTRAINT rooms_status_check, DROP CONSTRAINT rooms_deadline_check,
    DROP CONSTRAINT rooms_full_state_check;
ALTER TABLE arena.rooms
    ADD CONSTRAINT rooms_status_check CHECK (status IN (
        'waiting', 'playing', 'finished', 'closed', 'full-waiting', 'full-playing', 'full-finished',
        'friends-waiting', 'friends-playing', 'friends-finished',
        'friends-full-waiting', 'friends-full-playing', 'friends-full-finished')),
    ADD CONSTRAINT rooms_deadline_check CHECK ((status IN ('playing', 'full-playing', 'friends-playing', 'friends-full-playing')) =
        (turn_deadline IS NOT NULL)),
    ADD CONSTRAINT rooms_match_state_check CHECK ((status IN ('full-playing', 'full-finished', 'friends-playing', 'friends-finished',
        'friends-full-playing', 'friends-full-finished')) = COALESCE(jsonb_typeof(game->'active') = 'object', false));

CREATE INDEX rooms_friends_turn_deadline ON arena.rooms (turn_deadline) WHERE status IN ('friends-playing', 'friends-full-playing');

ALTER TABLE arena.seats DROP CONSTRAINT seats_slot_check, DROP CONSTRAINT seats_game_seat_check;
ALTER TABLE arena.seats ADD CONSTRAINT seats_slot_check CHECK (slot BETWEEN 0 AND 4),
    ADD CONSTRAINT seats_game_seat_check CHECK (game_seat BETWEEN 0 AND 4);
ALTER TABLE arena.receipts DROP CONSTRAINT receipts_slot_check;
ALTER TABLE arena.receipts ADD CONSTRAINT receipts_slot_check CHECK (slot BETWEEN 0 AND 4);
