-- Up Migration
ALTER TABLE arena.rooms ADD COLUMN lobby_owner_id uuid REFERENCES arena.owners(id);
ALTER TABLE arena.rooms ADD CONSTRAINT rooms_lobby_owner_check
    CHECK (lobby_owner_id IS NULL OR battle_games IS NOT NULL);
CREATE INDEX rooms_lobby_owner_created ON arena.rooms (lobby_owner_id, created_at DESC, id)
    WHERE lobby_owner_id IS NOT NULL;

-- Down Migration
DROP INDEX arena.rooms_lobby_owner_created;
ALTER TABLE arena.rooms DROP CONSTRAINT rooms_lobby_owner_check, DROP COLUMN lobby_owner_id;
