-- Up Migration
ALTER TABLE arena.seats ADD COLUMN draw_ready_id uuid;
ALTER TABLE arena.rooms DROP CONSTRAINT rooms_match_state_check;
ALTER TABLE arena.rooms ADD CONSTRAINT rooms_match_state_check CHECK (
    (status ~ '^(ranked-)?(full|friends|friends-full)-(playing|finished)$' OR
     (status ~ '^(ranked-)?(playing|finished)$' AND COALESCE(game->>'ruleset' = 'tractor-4p-quick-v2', false))) =
    COALESCE(jsonb_typeof(game->'active') = 'object', false));

-- Down Migration
ALTER TABLE arena.seats DROP COLUMN draw_ready_id;
ALTER TABLE arena.rooms DROP CONSTRAINT rooms_match_state_check;
ALTER TABLE arena.rooms ADD CONSTRAINT rooms_match_state_check CHECK (
    (status ~ '^(ranked-)?(full|friends|friends-full)-(playing|finished)$') =
    COALESCE(jsonb_typeof(game->'active') = 'object', false));
