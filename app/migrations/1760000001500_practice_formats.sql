-- Up Migration
CREATE OR REPLACE FUNCTION arena.practice_bedrock_queue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.bedrock OR NEW.state ? 'match' THEN
        NEW.bot_ready := false;
        NEW.claim_until := NULL;
    END IF;
    RETURN NEW;
END
$$;
CREATE INDEX practice_games_format_work ON arena.practice_games (updated_at) WHERE state ? 'match';

-- Down Migration
DROP INDEX arena.practice_games_format_work;
CREATE OR REPLACE FUNCTION arena.practice_bedrock_queue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.bedrock THEN
        NEW.bot_ready := false;
        NEW.claim_until := NULL;
    END IF;
    RETURN NEW;
END
$$;
