#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
suffix=$(openssl rand -hex 8)
db="tractor-arena-test-$suffix"
previous_dir=""
admin_password=$(openssl rand -hex 24)
app_password=$(openssl rand -hex 24)

docker run --detach --rm --name "$db" --publish 127.0.0.1::5432 \
  --env POSTGRES_USER=arena_admin --env POSTGRES_DB=tractor_arena \
  --env "POSTGRES_PASSWORD=$admin_password" postgres:17.9-alpine > /dev/null
cleanup() {
  docker stop "$db" > /dev/null
  if [[ -n "$previous_dir" ]]; then
    rm -r -- "$previous_dir"
  fi
}
trap cleanup EXIT
for attempt in {1..100}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U arena_admin -d tractor_arena > /dev/null; then
    break
  fi
  sleep 0.2
done
docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U arena_admin -d tractor_arena < ../infra/database.sql
printf "ALTER ROLE arena_app PASSWORD '%s';\n" "$app_password" | \
  docker exec -i "$db" psql -X -v ON_ERROR_STOP=1 -U arena_admin -d tractor_arena > /dev/null
address=$(docker port "$db" 5432/tcp)
app_url="postgres://arena_app:$app_password@$address/tractor_arena"
admin_url="postgres://arena_admin:$admin_password@$address/tractor_arena"

npm run build
env -u DATABASE_URL_FILE -u PGSSLROOTCERT ARENA_REQUIRE_TLS=0 DATABASE_URL="$admin_url" npm run migrate
export ARENA_TEST_DATABASE_URL="$app_url" ARENA_REQUIRE_TLS=0
unset DATABASE_URL_FILE PGSSLROOTCERT
if [[ "${1:-}" == check ]]; then
  shift
  node dist/test/check-agent.js "$@"
else
  if [[ -n "${ARENA_TEST_PREVIOUS_REV:-}" ]]; then
    previous_dir=$(mktemp -d)
    git -C .. archive --format=tar "$ARENA_TEST_PREVIOUS_REV" app | tar -xf - -C "$previous_dir"
    if cmp -s package-lock.json "$previous_dir/app/package-lock.json"; then
      ln -s "$PWD/node_modules" "$previous_dir/app/node_modules"
    else
      npm --prefix "$previous_dir/app" ci --ignore-scripts --no-audit --no-fund
    fi
    npm --prefix "$previous_dir/app" run build
    export ARENA_TEST_PREVIOUS_SERVER="$previous_dir/app/dist/src/server.js"
  fi
  node --test --test-concurrency=1 dist/test/*.test.js
fi
