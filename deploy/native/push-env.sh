#!/usr/bin/env bash
# Uploads your local .env to the server. It is the only way in: .env never goes through git.
#
#   deploy/native/push-env.sh [user@host]    (default: AGENTRING_USER@HOST from .env)
#
# The checkout must exist on the server, at AGENTRING_CHECKOUT if set, otherwise in the user's
# home under the same directory name as this checkout. The content is never printed.
# Restart the services afterwards.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd -P)"
env_file="$repo/.env"
die() { echo "push-env.sh: $*" >&2; exit 1; }
env_get() { { grep -m1 "^$1=" "$env_file" || true; } | cut -d= -f2-; }

[[ -f $env_file ]] || die "$env_file does not exist (template: .env.example)"
user=$(env_get AGENTRING_USER)
host=$(env_get HOST)
if [[ $# -ge 1 ]]; then
  target=$1
else
  [[ -n $user ]] || die "AGENTRING_USER is empty in $env_file: set it or pass user@host"
  [[ -n $host ]] || die "HOST is empty in $env_file: set it or pass user@host"
  target="$user@$host"
fi
checkout=$(env_get AGENTRING_CHECKOUT)
remote="${checkout:-$(basename "$repo")}/.env"

ssh "$target" "install -m 0600 /dev/stdin '$remote'" < "$env_file"
echo "Uploaded to $target:$remote"
echo "Apply it on the server: sudo systemctl restart agentring-relay agentring-vigia agentring-agent"
