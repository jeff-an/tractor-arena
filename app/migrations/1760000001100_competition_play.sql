-- Up Migration
ALTER TABLE arena.seats ADD COLUMN competition_ready_id uuid;

-- Down Migration
ALTER TABLE arena.seats DROP COLUMN competition_ready_id;
