-- Up Migration
ALTER TABLE arena.owners ALTER COLUMN google_subject DROP NOT NULL, ALTER COLUMN email DROP NOT NULL;

CREATE TABLE arena.owner_passwords (
    owner_id uuid PRIMARY KEY REFERENCES arena.owners(id),
    username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9_-]{2,31}$'),
    salt bytea NOT NULL CHECK (octet_length(salt) = 16),
    digest bytea NOT NULL CHECK (octet_length(digest) = 32)
);

CREATE TABLE arena.password_attempts (
    key text PRIMARY KEY,
    expires_at timestamptz NOT NULL,
    attempts integer NOT NULL CHECK (attempts > 0)
);
CREATE INDEX password_attempts_expiry ON arena.password_attempts (expires_at);
