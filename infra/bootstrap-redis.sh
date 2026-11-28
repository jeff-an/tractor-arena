#!/usr/bin/env bash
set -euo pipefail
umask 077

redis_image='redis:8.12.0-alpine@sha256:5af80107c1eeecb484a2269b80a26d12bfa6521787da4663bd9f19f60a163483'
volume_id='__REDIS_VOLUME_ID__'
mount_dir=/var/lib/tractor-arena-redis
socket_dir=/run/tractor-arena-redis
client_group=tractor-redis-clients
config_dir=/etc/tractor-arena/redis
network=tractor-arena-private

# Match the EBS volume ID because the NVMe device name can change on boot.
device_link="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${volume_id/-/}"
for attempt in {1..60}; do
  if [[ -b "$device_link" ]]; then
    break
  fi
  sleep 1
done
test -b "$device_link"
device=$(readlink -f "$device_link")

fs_type=$(blkid -s TYPE -o value "$device" || test "$?" -eq 2)
if [[ -z "$fs_type" ]]; then
  test "$(lsblk --noheadings --output TYPE "$device")" = disk
  test -z "$(wipefs --noheadings --output TYPE "$device")"
  mkfs.ext4 -q "$device"
else
  test "$fs_type" = ext4
fi
fs_uuid=$(blkid -s UUID -o value "$device")
install -d -m 0700 "$mount_dir"
fstab_source=$(findmnt --fstab --mountpoint "$mount_dir" --noheadings --output SOURCE || test "$?" -eq 1)
if [[ -z "$fstab_source" ]]; then
  printf 'UUID=%s %s ext4 defaults,nodev,nosuid,noexec,nofail,x-systemd.device-timeout=60s 0 2\n' \
    "$fs_uuid" "$mount_dir" >> /etc/fstab
else
  test "$fstab_source" = "UUID=$fs_uuid"
fi
if ! mountpoint -q "$mount_dir"; then
  mount "$mount_dir"
fi
test "$(findmnt --mountpoint "$mount_dir" --noheadings --output UUID)" = "$fs_uuid"
chmod 0700 "$mount_dir"

install -d -m 0700 -o 10001 -g 10001 "$mount_dir/data"
install -d -m 0700 "$config_dir"
if [[ ! -e "$mount_dir/password" ]]; then
  password_file=$(mktemp "$mount_dir/.password.XXXXXX")
  openssl rand -hex 32 > "$password_file"
  sync -f "$password_file"
  mv "$password_file" "$mount_dir/password"
  sync -f "$mount_dir"
fi
chmod 0600 "$mount_dir/password"
redis_password=$(< "$mount_dir/password")
[[ "$redis_password" =~ ^[a-f0-9]{64}$ ]]
password_hash=$(printf '%s' "$redis_password" | sha256sum | cut -d ' ' -f1)
unset redis_password

systemctl is-active --quiet docker
if ! getent group "$client_group" > /dev/null; then
  groupadd --system "$client_group"
fi
if ! docker network inspect "$network" > /dev/null 2>&1; then
  docker network create --internal "$network" > /dev/null
fi
test "$(docker network inspect --format '{{.Internal}}' "$network")" = true
if ! docker image inspect "$redis_image" > /dev/null 2>&1; then
  docker pull "$redis_image"
fi

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cat > "$scratch/redis.conf" <<'REDIS_CONF'
bind 0.0.0.0
protected-mode yes
port 6379
unixsocket /run/arena-redis/redis.sock
unixsocketperm 770
dir /data
aclfile /etc/redis/users.acl
save ""
appendonly yes
appendfsync always
no-appendfsync-on-rewrite no
maxmemory 128mb
maxmemory-policy noeviction
REDIS_CONF
printf 'user default off\nuser arena on #%s ~arena:* &arena:* +@all -@admin -@dangerous\n' \
  "$password_hash" > "$scratch/users.acl"

cat > "$scratch/tractor-arena-redis.service" <<SYSTEMD
[Unit]
Description=Tractor Arena Redis
Requires=docker.service
After=docker.service
RequiresMountsFor=$mount_dir

[Service]
ExecStartPre=/usr/bin/mountpoint -q $mount_dir
ExecStartPre=/usr/bin/install -d -m 2750 -o 10001 -g $client_group $socket_dir
ExecStartPre=-/usr/bin/docker rm --force tractor-arena-redis
ExecStart=/usr/bin/docker run --rm --name tractor-arena-redis --pull never \\
    --network $network --network-alias redis \\
    --user 10001:10001 --cap-drop ALL --security-opt no-new-privileges --read-only \\
    --memory 384m --memory-swap 384m --log-opt max-size=10m --log-opt max-file=3 \\
    --mount type=bind,src=$mount_dir/data,dst=/data \\
    --mount type=bind,src=$socket_dir,dst=/run/arena-redis \\
    --mount type=bind,src=$config_dir/redis.conf,dst=/etc/redis/redis.conf,readonly \\
    --mount type=bind,src=$config_dir/users.acl,dst=/etc/redis/users.acl,readonly \\
    $redis_image redis-server /etc/redis/redis.conf
ExecStop=/usr/bin/docker stop --time 30 tractor-arena-redis
Restart=always
RestartSec=3
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
SYSTEMD

service_file=/etc/systemd/system/tractor-arena-redis.service
restart=false
if ! cmp -s "$scratch/redis.conf" "$config_dir/redis.conf" || \
   ! cmp -s "$scratch/users.acl" "$config_dir/users.acl" || \
   ! cmp -s "$scratch/tractor-arena-redis.service" "$service_file"; then
  restart=true
  install -m 0440 -g 10001 "$scratch/redis.conf" "$config_dir/redis.conf"
  install -m 0440 -g 10001 "$scratch/users.acl" "$config_dir/users.acl"
  install -m 0644 "$scratch/tractor-arena-redis.service" "$service_file"
fi
systemctl daemon-reload
systemctl enable tractor-arena-redis.service
if [[ "$restart" == true ]]; then
  systemctl restart tractor-arena-redis.service
else
  systemctl start tractor-arena-redis.service
fi

for attempt in {1..20}; do
  if result=$(REDISCLI_AUTH=$(< "$mount_dir/password") docker exec --env REDISCLI_AUTH \
      tractor-arena-redis redis-cli --user arena PING 2>/dev/null) && [[ "$result" == PONG ]]; then
    exit 0
  fi
  sleep 1
done
printf 'Redis failed its authenticated health check.\n' >&2
exit 1
