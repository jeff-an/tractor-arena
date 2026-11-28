#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
suffix=$(openssl rand -hex 8)
db="tractor-arena-test-$suffix"
previous_dir=""
cache_dir=""
redis="tractor-arena-redis-test-$suffix"
admin_password=$(openssl rand -hex 24)
app_password=$(openssl rand -hex 24)

docker run --detach --rm --name "$db" --publish 127.0.0.1::5432 \
  --env POSTGRES_USER=arena_admin --env POSTGRES_DB=tractor_arena \
  --env "POSTGRES_PASSWORD=$admin_password" postgres:17.9-alpine > /dev/null
cleanup() {
  docker unpause "$db" > /dev/null 2>&1 || true
  docker stop "$db" > /dev/null || true
  if [[ -n "$cache_dir" ]]; then
    docker unpause "$redis" > /dev/null 2>&1 || true
    docker rm --force --volumes "$redis" > /dev/null 2>&1 || true
    rm -r -- "$cache_dir"
  fi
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
export ARENA_TEST_DATABASE_URL="$app_url" ARENA_TEST_POSTGRES_CONTAINER="$db" ARENA_REQUIRE_TLS=0
unset DATABASE_URL_FILE PGSSLROOTCERT
if [[ "${1:-}" == check ]]; then
  shift
  node dist/test/check-agent.js "$@"
else
  cache_dir=$(mktemp -d)
  redis_password=$(openssl rand -hex 32)
  printf '%s\n' "$redis_password" > "$cache_dir/password"
  chmod 0600 "$cache_dir/password"
  password_hash=$(printf '%s' "$redis_password" | sha256sum | cut -d ' ' -f1)
  printf 'user default off\nuser arena on #%s ~arena:* &arena:* +@all -@admin -@dangerous\n' "$password_hash" > "$cache_dir/users.acl"
  chmod 0644 "$cache_dir/users.acl"
  docker run --detach --name "$redis" --publish 127.0.0.1::6379 \
    --mount "type=bind,src=$cache_dir/users.acl,dst=/etc/redis/users.acl,readonly" \
    redis:8.12.0-alpine@sha256:5af80107c1eeecb484a2269b80a26d12bfa6521787da4663bd9f19f60a163483 \
    redis-server --aclfile /etc/redis/users.acl --appendonly yes --appendfsync always > /dev/null
  redis_ready=false
  for attempt in {1..60}; do
    if [[ $(REDISCLI_AUTH="$redis_password" docker exec --env REDISCLI_AUTH "$redis" redis-cli --user arena PING 2>/dev/null) == PONG ]]; then
      redis_ready=true
      break
    fi
    sleep 0.2
  done
  if [[ "$redis_ready" != true ]]; then
    docker logs --tail 15 "$redis" >&2
    exit 1
  fi
  export ARENA_TEST_REDIS_CONTAINER="$redis" ARENA_REDIS_PASSWORD_FILE="$cache_dir/password"
  export ARENA_REDIS_URL="redis://$(docker port "$redis" 6379/tcp)"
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
  node --test --test-concurrency=1 "$@" dist/test/*.test.js
fi
