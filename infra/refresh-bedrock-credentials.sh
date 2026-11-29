#!/usr/bin/env bash
set -euo pipefail
umask 077

role=${1:?Specify the inference role}
region=${2:?Specify the AWS Region}
group=${3:?Specify the application group}
directory=/run/tractor-arena-bedrock
temp=$(mktemp "$directory/.credentials.XXXXXX")
trap 'unlink "$temp" 2>/dev/null || true' EXIT
AWS_PAGER= aws sts assume-role --role-arn "$role" --role-session-name tractor-arena-hosted-play \
  --duration-seconds 3600 --region "$region" --query Credentials --output json > "$temp"
chown root:"$group" "$temp"
chmod 0640 "$temp"
mv -f -- "$temp" "$directory/credentials.json"
