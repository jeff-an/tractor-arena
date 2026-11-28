#!/usr/bin/env bash
set -euo pipefail

caddy_image='caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'

install -d -m 0755 /etc/tractor-arena
cat > /etc/tractor-arena/Caddyfile <<'CADDYFILE'
__CADDYFILE__
CADDYFILE

dnf install -y docker
systemctl enable --now docker
systemctl enable --now amazon-ssm-agent

docker run --rm \
  --entrypoint caddy \
  --mount type=bind,src=/etc/tractor-arena/Caddyfile,dst=/etc/caddy/Caddyfile,readonly \
  "$caddy_image" validate --config /etc/caddy/Caddyfile --adapter caddyfile

docker run --detach --name tractor-arena-edge --restart unless-stopped \
  --publish 80:80 \
  --mount type=bind,src=/etc/tractor-arena/Caddyfile,dst=/etc/caddy/Caddyfile,readonly \
  "$caddy_image"
