-- Up Migration
CREATE TABLE arena.match_maintenance (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    epoch uuid,
    last_replayed_epoch uuid
);
INSERT INTO arena.match_maintenance DEFAULT VALUES;

CREATE FUNCTION arena.fence_room_writes() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    active_epoch uuid;
BEGIN
    SELECT epoch INTO STRICT active_epoch FROM arena.match_maintenance FOR SHARE;
    IF active_epoch IS NOT NULL AND current_setting('arena.replay_epoch', true) IS DISTINCT FROM active_epoch::text THEN
        RAISE EXCEPTION 'Arena rooms are recording in Redis' USING ERRCODE = '55000';
    END IF;
    RETURN NULL;
END;
$$;

-- Every existing lobby and turn mutation updates the room in the same transaction.
CREATE TRIGGER fence_room_writes BEFORE INSERT OR UPDATE OR DELETE ON arena.rooms
    FOR EACH STATEMENT EXECUTE FUNCTION arena.fence_room_writes();
