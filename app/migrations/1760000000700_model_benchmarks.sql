-- Up Migration
CREATE TABLE arena.model_benchmarks (
    seed text PRIMARY KEY CHECK (seed ~ '^[a-f0-9]{64}$'),
    protocol text NOT NULL,
    record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
    board jsonb NOT NULL CHECK (jsonb_typeof(board) = 'object'),
    rounds integer NOT NULL UNIQUE CHECK (rounds > 0),
    published_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON arena.model_benchmarks FROM arena_app;
GRANT SELECT (protocol, board, rounds) ON arena.model_benchmarks TO arena_app;
