#!/usr/bin/env bash
# Updates the native relay, vigia and voice AI: git pull, build and restart.
#
#   sudo <checkout>/deploy/native/update.sh
#
# Git and npm run as AGENTRING_USER (the owner of the checkout). LiveKit isn't touched: if the
# templates in deploy/native/ or the switches in .env changed, run install.sh again.
set -euo pipefail

SCRIPT=update.sh
# shellcheck source-path=SCRIPTDIR source=lib.sh disable=SC2034
source "$(dirname "$0")/lib.sh"

[[ $EUID -eq 0 ]] || die "run it as root (sudo $0)"
load_config
as_user() { runuser -u "$RUN_USER" -- env HOME="$HOME_DIR" "$@"; }
readonly UNITS=/etc/systemd/system
readonly HEALTH_URL="http://$HOST:$PORT/healthz"
readonly VIGIA_HEALTH_URL="http://$HOST:$VIGIA_PORT/healthz"

wait_healthy() {
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null --max-time 2 "$1"; then return 0; fi
    sleep 1
  done
  return 1
}

before=$(as_user git -C "$REPO" rev-parse HEAD)
as_user git -C "$REPO" pull --ff-only
after=$(as_user git -C "$REPO" rev-parse HEAD)
echo "$before -> $after"

as_user bash -c 'cd "$1" && npm ci --no-audit --no-fund && npm run build' _ "$REPO/relay"
systemctl restart agentring-relay.service
wait_healthy "$HEALTH_URL" || die "the relay doesn't answer at $HEALTH_URL (journalctl -u agentring-relay -n 50 --no-pager)"
echo "OK  relay  $HEALTH_URL"

if [[ $VIGIA_ENABLED -eq 1 && -f $UNITS/agentring-vigia.service ]]; then
  as_user bash -c 'cd "$1" && npm ci --no-audit --no-fund && npm run build' _ "$REPO/vigia"
  # With the repair helper the vigia runs from root's copy, not from the checkout.
  [[ ! -f $UNITS/vigia-repair.socket ]] || "$HERE/vigia-sync.sh"
  systemctl restart agentring-vigia.service
  wait_healthy "$VIGIA_HEALTH_URL" || die "the vigia doesn't answer at $VIGIA_HEALTH_URL (journalctl -u agentring-vigia -n 50 --no-pager)"
  echo "OK  vigia  $VIGIA_HEALTH_URL"
fi

if [[ $VOICE_AI_ENABLED -eq 1 && -f $UNITS/agentring-agent.service ]]; then
  as_user "$AI_DIR/venv/bin/pip" -q install --no-cache-dir -r "$REPO/daemon/requirements.lock"
  as_user "$AI_DIR/venv/bin/pip" -q install --no-cache-dir --no-deps --force-reinstall "$REPO/daemon"
  systemctl restart agentring-agent.service
  systemctl is-active --quiet agentring-agent.service || die "the voice agent doesn't start (journalctl -u agentring-agent -n 50 --no-pager)"
  echo "OK  voice agent"
fi

# What install.sh would now do differently: switches changed in .env, or templates that render differently.
stale=()
want() {
  local unit=$1 enabled=$2
  if [[ $enabled -eq 1 && ! -f $UNITS/$unit ]] || [[ $enabled -eq 0 && -f $UNITS/$unit ]]; then
    stale+=("$unit (switch in .env)")
  elif [[ -f $UNITS/$unit ]] && ! cmp -s <(render "$HERE/$unit") "$UNITS/$unit"; then
    stale+=("$unit")
  fi
}
want livekit.service 1
want agentring-relay.service 1
want agentring-vigia.service "$VIGIA_ENABLED"
want agentring-coturn.service "$TURN_TLS_ENABLED"
want agentring-llm.service "$VOICE_AI_ENABLED"
want agentring-agent.service "$VOICE_AI_ENABLED"
want cerebro.service "$CEREBRO_SERVICE"
if { [[ $VIGIA_REPAIR_ENABLED -eq 1 ]] && [[ ! -f $UNITS/vigia-repair.socket ]]; } \
  || { [[ $VIGIA_REPAIR_ENABLED -eq 0 ]] && [[ -f $UNITS/vigia-repair.socket ]]; }; then
  stale+=("repair helper (VIGIA_REPAIR_ENABLED)")
fi
if ! cmp -s "$HERE/wait-for-ip.sh" "$LIBEXEC/wait-for-ip"; then
  stale+=(wait-for-ip)
fi
if ! cmp -s "$HERE/env-defaults.sh" "$LIBEXEC/env-defaults"; then
  stale+=(env-defaults)
fi
if [[ $before != "$after" ]] && ! as_user git -C "$REPO" diff --quiet "$before" "$after" -- \
  deploy/native/livekit.yaml deploy/native/turnserver.conf deploy/native/turn-cert-deploy.sh \
  deploy/native/install.sh deploy/native/lib.sh deploy/native/ai-build.sh; then
  stale+=("livekit.yaml, turnserver.conf, TURN hook, install.sh, lib.sh or ai-build.sh")
fi
if [[ ${#stale[@]} -gt 0 ]]; then
  echo "deploy/native or .env changed (${stale[*]}): run sudo $HERE/install.sh to apply it"
fi
