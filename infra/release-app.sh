#!/usr/bin/env bash
# Run as root through SSM after applying compatible database migrations.
set -euo pipefail
umask 077

revision=${1:?Specify a full Git commit SHA}
database_host=${2:?Specify the private RDS host}
secret_arn=${3:?Specify the runtime database secret ARN}
region=${4:-us-west-2}
inference_role=${5:-}
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
[[ "$database_host" =~ ^[a-z0-9.-]+\.rds\.amazonaws\.com$ ]]
[[ "$region" =~ ^[a-z0-9-]+$ ]]
[[ "$secret_arn" == arn:aws:secretsmanager:"$region":*:secret:arena-database-app-* ]]

if ! command -v node-22 >/dev/null || ! command -v npm-22 >/dev/null || ! command -v git >/dev/null; then
  dnf install -y nodejs22 nodejs22-npm git-core
fi
node_bin=$(command -v node-22)
npm_bin=$(command -v npm-22)
run_user=tractor-arena
if ! id "$run_user" > /dev/null 2>&1; then
  useradd --system --home-dir /var/lib/tractor-arena-app --create-home --shell /sbin/nologin "$run_user"
fi

root=/opt/tractor-arena
config=/etc/tractor-arena/app
signing_key=/var/lib/tractor-arena-redis/arena-signing-key
mountpoint -q /var/lib/tractor-arena-redis
install -d -m 0755 "$root/releases" "$config"
scratch=$(mktemp -d "$root/.release.XXXXXX")
trap 'rm -r -- "$scratch"' EXIT

release="$root/releases/$revision"
if [[ ! -d "$release" ]]; then
  git init --quiet --bare "$scratch/git"
  git --git-dir="$scratch/git" fetch --quiet --depth 1 https://github.com/jeff-an/tractor-arena.git "$revision"
  test "$(git --git-dir="$scratch/git" rev-parse FETCH_HEAD)" = "$revision"
  install -d -m 0755 "$scratch/tree"
  git --git-dir="$scratch/git" archive "$revision" | tar -x -C "$scratch/tree"
  chmod 0755 "$scratch"
  chown -R "$run_user:$run_user" "$scratch/tree"
  runuser -u "$run_user" -- "$npm_bin" --prefix "$scratch/tree/app" ci --ignore-scripts --no-audit --no-fund
  runuser -u "$run_user" -- "$npm_bin" --prefix "$scratch/tree/app" run build
  runuser -u "$run_user" -- "$npm_bin" --prefix "$scratch/tree/app" prune --omit=dev --ignore-scripts --no-audit --no-fund
  chown -R root:root "$scratch/tree"
  chmod -R a+rX "$scratch/tree"
  mv "$scratch/tree" "$release"
fi
runuser -u "$run_user" -- test -r "$release/app/dist/src/server.js"

curl --fail --silent --show-error --location --max-time 20 \
  "https://truststore.pki.rds.amazonaws.com/$region/$region-bundle.pem" > "$scratch/ca.pem"
install -m 0644 "$scratch/ca.pem" "$config/rds-ca.pem"
aws secretsmanager get-secret-value --region "$region" --secret-id "$secret_arn" \
  --query SecretString --output text | python3 -c '
import json, sys
from urllib.parse import quote
credential = json.load(sys.stdin)
assert credential["username"] == "arena_app"
print("postgresql://arena_app:" + quote(credential["password"], safe="") + "@" + sys.argv[1] + ":5432/tractor_arena")
' "$database_host" > "$scratch/database-url"
install -m 0600 "$scratch/database-url" "$config/database-url"
if [[ ! -e "$signing_key" ]]; then
  openssl rand -hex 32 > "$scratch/signing-key"
  install -m 0600 "$scratch/signing-key" "$signing_key"
fi

bridge=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
[[ "$bridge" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
redis_setup=""
if [[ -S /run/tractor-arena-redis/redis.sock ]] && getent group tractor-redis-clients > /dev/null; then
  redis_setup=$(cat <<'SYSTEMD_REDIS'
Environment=ARENA_REDIS_SOCKET=/run/tractor-arena-redis/redis.sock
Environment=ARENA_REDIS_PASSWORD_FILE=%d/redis-password
LoadCredential=redis-password:/var/lib/tractor-arena-redis/password
SupplementaryGroups=tractor-redis-clients
SYSTEMD_REDIS
  )
fi
optional_credentials=""
for setting in STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET ARENA_HOSTED_GATEWAY_KEY; do
  case "$setting" in
    STRIPE_SECRET_KEY) credential=stripe-secret-key ;;
    STRIPE_WEBHOOK_SECRET) credential=stripe-webhook-secret ;;
    ARENA_HOSTED_GATEWAY_KEY) credential=hosted-gateway-key ;;
  esac
  if [[ -s "$config/$credential" ]]; then
    optional_credentials+=$'\n'"LoadCredential=$credential:$config/$credential"
    optional_credentials+=$'\n'"Environment=${setting}_FILE=%d/$credential"
  fi
done
if [[ -n "$inference_role" ]]; then
  [[ "$inference_role" =~ ^arn:aws:iam::[0-9]{12}:role/arena-hosted-inference-[a-f0-9]+$ ]]
  install -d -m 0755 /usr/local/libexec
  install -m 0700 "$release/infra/refresh-bedrock-credentials.sh" /usr/local/libexec/tractor-arena-refresh-bedrock
  cat > "$scratch/tractor-arena-bedrock-credentials.service" <<BEDROCK_SERVICE
[Unit]
Description=Refresh scoped Tractor Arena Bedrock role credentials
After=network-online.target

[Service]
Type=oneshot
RuntimeDirectory=tractor-arena-bedrock
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
ExecStart=/usr/local/libexec/tractor-arena-refresh-bedrock $inference_role $region $run_user
NoNewPrivileges=true
ProtectHome=true
PrivateTmp=true
BEDROCK_SERVICE
  cat > "$scratch/tractor-arena-bedrock-credentials.timer" <<'BEDROCK_TIMER'
[Unit]
Description=Refresh Tractor Arena Bedrock role credentials periodically

[Timer]
OnBootSec=30s
OnUnitActiveSec=10min
AccuracySec=30s

[Install]
WantedBy=timers.target
BEDROCK_TIMER
  install -m 0644 "$scratch/tractor-arena-bedrock-credentials.service" /etc/systemd/system/tractor-arena-bedrock-credentials.service
  install -m 0644 "$scratch/tractor-arena-bedrock-credentials.timer" /etc/systemd/system/tractor-arena-bedrock-credentials.timer
  systemctl daemon-reload
  systemctl start tractor-arena-bedrock-credentials.service
  systemctl enable --now tractor-arena-bedrock-credentials.timer
  optional_credentials+=$'\n'"Environment=ARENA_HOSTED_BEDROCK_REGION=$region"
  optional_credentials+=$'\n'"Environment=ARENA_BEDROCK_CREDENTIALS_FILE=/run/tractor-arena-bedrock/credentials.json"
fi
cat > "$scratch/tractor-arena-app.service" <<SYSTEMD
[Unit]
Description=Tractor Arena headless API
After=network-online.target docker.service tractor-arena-redis.service
Requires=docker.service
RequiresMountsFor=/var/lib/tractor-arena-redis

[Service]
Type=simple
User=$run_user
Group=$run_user
WorkingDirectory=$root/current/app
Environment=NODE_ENV=production
Environment=HOST=$bridge
Environment=PORT=3000
Environment=ARENA_PUBLIC_URL=https://tractorarena.ai
Environment=ARENA_TRUST_PROXY=1
Environment=ARENA_REQUIRE_TLS=1
Environment=PGSSLROOTCERT=$config/rds-ca.pem
Environment=DATABASE_URL_FILE=%d/database-url
Environment=ARENA_SIGNING_KEY_FILE=%d/signing-key
LoadCredential=database-url:$config/database-url
LoadCredential=signing-key:$signing_key
$redis_setup
$optional_credentials
ExecStart=$node_bin $root/current/app/dist/src/server.js
Restart=on-failure
RestartSec=2
TimeoutStopSec=30
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
IPAddressDeny=169.254.169.254/32

[Install]
WantedBy=multi-user.target
SYSTEMD
install -m 0644 "$scratch/tractor-arena-app.service" /etc/systemd/system/tractor-arena-app.service
systemctl daemon-reload

cat > "$scratch/Caddyfile" <<CADDY
:80 {
    @browserHome {
        path /
        header Accept *text/html*
    }
    handle @browserHome {
        reverse_proxy $bridge:3000
    }
    @api path /v1/* /readyz /leaderboard /lobbies /lobby/* /account /research /methodology /play /plans /arena-assets/* /favicon.svg
    handle @api {
        reverse_proxy $bridge:3000 {
            header_up X-Arena-Client-IP {http.request.header.X-Forwarded-For}
        }
    }
    handle {
        respond /healthz "ok" 200
        respond / "Tractor Arena" 200
        respond 404
    }
}
CADDY
edge=tractor-arena-edge
docker exec -i "$edge" sh -c 'cat > /tmp/arena-release.Caddyfile' < "$scratch/Caddyfile"
docker exec "$edge" caddy validate --config /tmp/arena-release.Caddyfile --adapter caddyfile

previous=$(readlink "$root/current" || true)
if [[ -n "$previous" ]] && ! runuser -u "$run_user" -- test -r "$previous/app/dist/src/server.js"; then
  previous=
fi
activate() {
  ln -s "$1" "$scratch/next"
  mv -Tf "$scratch/next" "$root/current"
}
rollback() {
  if [[ -n "$previous" ]]; then
    activate "$previous"
    systemctl restart tractor-arena-app
  else
    systemctl stop tractor-arena-app
    unlink "$root/current"
  fi
}
activate "$release"
if systemctl is-failed --quiet tractor-arena-app; then
  systemctl reset-failed tractor-arena-app
fi
if ! systemctl restart tractor-arena-app; then
  rollback
  exit 1
fi
ready=false
for attempt in {1..25}; do
  if curl --fail --silent --max-time 2 "http://$bridge:3000/readyz" > /dev/null; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "$ready" != true ]] || ! docker exec "$edge" caddy reload --config /tmp/arena-release.Caddyfile --adapter caddyfile; then
  rollback
  exit 1
fi
cat "$scratch/Caddyfile" > /etc/tractor-arena/Caddyfile
systemctl enable tractor-arena-app
printf 'Arena release %s is ready.\n' "$revision"
