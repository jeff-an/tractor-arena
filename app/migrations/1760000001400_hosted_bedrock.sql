-- Up Migration
ALTER TABLE arena.practice_games
    ADD COLUMN bedrock boolean NOT NULL DEFAULT false,
    ADD COLUMN bedrock_claim_until timestamptz;

CREATE INDEX practice_games_bedrock_work ON arena.practice_games (updated_at) WHERE bedrock;

-- Keep Bedrock tables out of the legacy Gateway queue, even if an older
-- release admits the player's next move while the application is rolling back.
CREATE FUNCTION arena.practice_bedrock_queue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.bedrock THEN
        NEW.bot_ready := false;
        NEW.claim_until := NULL;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER practice_bedrock_queue BEFORE INSERT OR UPDATE ON arena.practice_games
    FOR EACH ROW EXECUTE FUNCTION arena.practice_bedrock_queue();

-- Down Migration
-- Apply only after all Bedrock tables have finished. Application rollback keeps this migration.
DROP TRIGGER practice_bedrock_queue ON arena.practice_games;
DROP FUNCTION arena.practice_bedrock_queue();
DROP INDEX arena.practice_games_bedrock_work;
ALTER TABLE arena.practice_games DROP COLUMN bedrock, DROP COLUMN bedrock_claim_until;
