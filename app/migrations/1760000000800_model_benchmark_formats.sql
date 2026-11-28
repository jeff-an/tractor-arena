-- Up Migration
ALTER TABLE arena.model_benchmarks DROP CONSTRAINT model_benchmarks_rounds_key;
ALTER TABLE arena.model_benchmarks ADD UNIQUE (protocol, rounds);
