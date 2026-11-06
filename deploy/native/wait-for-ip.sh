#!/bin/sh
# ExecStartPre helper: waits until an IPv4 address is configured on some interface, so a service
# that binds to that address doesn't die with EADDRNOTAVAIL when it starts before the network is up.
#
#   wait-for-ip <ipv4> [seconds to wait, default 60]
#
# install.sh installs it as /usr/local/libexec/agentring/wait-for-ip.
set -eu

addr=${1:?usage: wait-for-ip <ipv4> [seconds]}
timeout=${2:-60}

i=0
while ! ip -4 -o addr show | grep -Fq " inet $addr/"; do
  i=$((i + 1))
  if [ "$i" -ge "$timeout" ]; then
    echo "wait-for-ip: $addr is not configured on any interface after ${timeout}s" >&2
    exit 1
  fi
  sleep 1
done
