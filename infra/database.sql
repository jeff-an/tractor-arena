-- Run as the RDS admin in tractor_arena through Systems Manager with verified TLS.
\set ON_ERROR_STOP on
BEGIN;

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'arena_owner') THEN
        CREATE ROLE arena_owner NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'arena_app') THEN
        CREATE ROLE arena_app LOGIN NOINHERIT;
    END IF;
END
$$;

GRANT arena_owner TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;

REVOKE ALL ON DATABASE tractor_arena FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE tractor_arena TO arena_app;

CREATE SCHEMA IF NOT EXISTS arena AUTHORIZATION arena_owner;
CREATE SCHEMA IF NOT EXISTS arena_migrations AUTHORIZATION arena_owner;
REVOKE ALL ON SCHEMA arena_migrations FROM PUBLIC;
ALTER ROLE arena_app IN DATABASE tractor_arena SET search_path = arena;

SET LOCAL ROLE arena_owner;
GRANT USAGE ON SCHEMA arena TO arena_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA arena TO arena_app;
-- Benchmark archives are operator-only even when database bootstrap is rerun.
DO $$
BEGIN
    IF to_regclass('arena.model_benchmarks') IS NOT NULL THEN
        REVOKE ALL ON arena.model_benchmarks FROM arena_app;
        GRANT SELECT (protocol, board, rounds) ON arena.model_benchmarks TO arena_app;
    END IF;
END
$$;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA arena TO arena_app;
ALTER DEFAULT PRIVILEGES FOR ROLE arena_owner IN SCHEMA arena
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO arena_app;
ALTER DEFAULT PRIVILEGES FOR ROLE arena_owner IN SCHEMA arena
    GRANT USAGE ON SEQUENCES TO arena_app;
ALTER DEFAULT PRIVILEGES FOR ROLE arena_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA arena FROM PUBLIC;
RESET ROLE;

CREATE SCHEMA IF NOT EXISTS arena_diagnostics;
REVOKE ALL ON SCHEMA arena_diagnostics FROM PUBLIC;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA arena_diagnostics;

COMMIT;
