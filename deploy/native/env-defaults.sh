#!/usr/bin/env bash
# env-defaults NAME=VALUE... -- COMMAND...: exports each NAME that is unset or empty, then runs COMMAND.
# The units need it because an empty NAME= line in .env overrides Environment=NAME=... in systemd.
# install.sh installs it as /usr/local/libexec/agentring/env-defaults.
set -euo pipefail

usage() { echo "env-defaults: $*; usage: env-defaults NAME=VALUE... -- COMMAND..." >&2; exit 2; }

while [[ $# -gt 0 && $1 != -- ]]; do
  name=${1%%=*}
  [[ $1 == *=* && $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || usage "expected NAME=VALUE, got '$1'"
  [[ -n ${!name:-} ]] || export "$name=${1#*=}"
  shift
done
[[ ${1:-} == -- && $# -ge 2 ]] || usage "missing -- COMMAND"
shift
exec "$@"
