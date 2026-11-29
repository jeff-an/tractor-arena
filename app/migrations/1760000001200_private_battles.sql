-- Up Migration
ALTER TABLE arena.rooms ADD COLUMN battle_games integer;
ALTER TABLE arena.rooms DROP CONSTRAINT rooms_status_check, DROP CONSTRAINT rooms_match_state_check;
ALTER TABLE arena.rooms
    ADD CONSTRAINT rooms_status_check CHECK (status = 'closed' OR
        status ~ '^(ranked-|battle-)?((full|friends|friends-full)-)?(waiting|playing|finished)$'),
    ADD CONSTRAINT rooms_battle_games_check CHECK (
        (battle_games IS NULL OR battle_games BETWEEN 1 AND 5) AND
        (status = 'closed' OR ((status LIKE 'battle-%') = (battle_games IS NOT NULL)))),
    ADD CONSTRAINT rooms_match_state_check CHECK (
        (status ~ '^(ranked-|battle-)?(full|friends|friends-full)-(playing|finished)$' OR
         (status ~ '^(ranked-|battle-)?(playing|finished)$' AND COALESCE(game->>'ruleset' = 'tractor-4p-quick-v2', false))) =
        COALESCE(jsonb_typeof(game->'active') = 'object', false));

-- Down Migration
-- Preserve the schema while battle rooms exist. The previous server can use the upgraded database.
ALTER TABLE arena.rooms DROP CONSTRAINT rooms_status_check, DROP CONSTRAINT rooms_match_state_check,
    DROP CONSTRAINT rooms_battle_games_check, DROP COLUMN battle_games;
ALTER TABLE arena.rooms
    ADD CONSTRAINT rooms_status_check CHECK (status = 'closed' OR
        status ~ '^(ranked-)?((full|friends|friends-full)-)?(waiting|playing|finished)$'),
    ADD CONSTRAINT rooms_match_state_check CHECK (
        (status ~ '^(ranked-)?(full|friends|friends-full)-(playing|finished)$' OR
         (status ~ '^(ranked-)?(playing|finished)$' AND COALESCE(game->>'ruleset' = 'tractor-4p-quick-v2', false))) =
        COALESCE(jsonb_typeof(game->'active') = 'object', false));
