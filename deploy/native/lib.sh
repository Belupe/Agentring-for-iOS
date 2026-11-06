# Shared by install.sh and update.sh: reads the .env and renders the @NAME@ templates. Sourced, not run.
# shellcheck disable=SC2034  # the variables set here are read by install.sh and update.sh
# shellcheck shell=bash

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(cd "$HERE/../.." && pwd -P)"
ENV_FILE="$REPO/.env"
DATA="$REPO/data"
LIBEXEC=/usr/local/libexec/agentring
SCRIPT=${SCRIPT:-$(basename "$0")}

die() { echo "$SCRIPT: $*" >&2; exit 1; }

# Read key by key: the values are literals for systemd, not shell.
env_get() { { grep -m1 "^$1=" "$ENV_FILE" || true; } | cut -d= -f2-; }

env_or() {
  local value
  value=$(env_get "$1")
  echo "${value:-$2}"
}

need_env() {
  local value
  value=$(env_get "$1")
  [[ -n $value ]] || die "$1 is missing or empty in $ENV_FILE: set it to $2 (see .env.example)"
  echo "$value"
}

port_env() {
  local value
  if [[ -n ${2:-} ]]; then value=$(env_or "$1" "$2"); else value=$(need_env "$1" "a TCP/UDP port number"); fi
  [[ $value =~ ^[0-9]+$ && $value -ge 1 && $value -le 65535 ]] || die "$1 in $ENV_FILE must be a port number (got '$value')"
  echo "$value"
}

# env_bool <key> <true|false>: prints 1 or 0. Accepts true/1/yes/on and false/0/no/off/empty.
env_bool() {
  local value
  if grep -q "^$1=" "$ENV_FILE"; then value=$(env_get "$1"); else value=$2; fi
  case "$(tr '[:upper:]' '[:lower:]' <<<"$value")" in
    true | 1 | yes | on) echo 1 ;;
    false | 0 | no | off | "") echo 0 ;;
    *) die "$1 in $ENV_FILE must be true or false (got '$value')" ;;
  esac
}

# Every value a template can ask for. A template that uses any other @NAME@ fails to render.
load_config() {
  [[ -s $ENV_FILE ]] || die "missing $ENV_FILE: upload it with deploy/native/push-env.sh (template: .env.example)"
  RUN_USER=$(need_env AGENTRING_USER "the system user that owns the checkout and runs the services")
  [[ $RUN_USER =~ ^[a-z_][a-z0-9_-]*$ ]] || die "AGENTRING_USER in $ENV_FILE is not a valid user name"
  id "$RUN_USER" >/dev/null 2>&1 || die "user $RUN_USER (AGENTRING_USER) does not exist"
  HOME_DIR=$(getent passwd "$RUN_USER" | cut -d: -f6)
  [[ -d $HOME_DIR ]] || die "the home directory of $RUN_USER ($HOME_DIR) does not exist"
  HOST=$(need_env HOST "this server's LAN IPv4 address")
  [[ $HOST =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "HOST in $ENV_FILE must be an IPv4 address (got '$HOST')"
  PORT=$(port_env PORT)
  VIGIA_PORT=$(port_env VIGIA_PORT)
  LIVEKIT_PORT=$(port_env LIVEKIT_PORT 7880)
  LIVEKIT_TCP_PORT=$(port_env LIVEKIT_TCP_PORT 7881)
  LIVEKIT_UDP_START=$(port_env LIVEKIT_UDP_START 50000)
  LIVEKIT_UDP_END=$(port_env LIVEKIT_UDP_END 50100)
  LIVEKIT_TURN_RELAY_START=$(port_env LIVEKIT_TURN_RELAY_START 30000)
  LIVEKIT_TURN_RELAY_END=$(port_env LIVEKIT_TURN_RELAY_END 40000)
  TURN_UDP_PORT=$(port_env TURN_UDP_PORT 3478)
  TURN_TLS_PORT=$(port_env TURN_TLS_PORT 5349)
  COTURN_RELAY_START=$(port_env COTURN_RELAY_START 40100)
  COTURN_RELAY_END=$(port_env COTURN_RELAY_END 40199)
  LLM_PORT=$(port_env LLM_PORT 8095)
  STT_PORT=$(port_env STT_PORT 8796)
  CEREBRO_PORT=$(port_env CEREBRO_PORT 8096)
  local range
  for range in LIVEKIT_UDP LIVEKIT_TURN_RELAY COTURN_RELAY; do
    local start="${range}_START" end="${range}_END"
    [[ ${!start} -le ${!end} ]] || die "${range}_START must not be above ${range}_END in $ENV_FILE"
  done
  TURN_DOMAIN=$(env_get TURN_DOMAIN)
  [[ -z $TURN_DOMAIN || $TURN_DOMAIN =~ ^[A-Za-z0-9.-]+$ ]] || die "TURN_DOMAIN in $ENV_FILE must be a bare host name"
  case "$(env_get LANGUAGE | cut -d: -f1 | tr '[:upper:]' '[:lower:]' | cut -c1-2)" in
    es) VOICE_LANGUAGE=es ;;
    *) VOICE_LANGUAGE=en ;;
  esac
  VIGIA_ENABLED=$(env_bool VIGIA_ENABLED true)
  VIGIA_REPAIR_ENABLED=$(env_bool VIGIA_REPAIR_ENABLED false)
  VOICE_AI_ENABLED=$(env_bool VOICE_AI_ENABLED true)
  TURN_TLS_ENABLED=$(env_bool TURN_TLS_ENABLED false)
  CEREBRO_ENABLED=$(env_bool CEREBRO_ENABLED true)
  if [[ $TURN_TLS_ENABLED -eq 1 && -z $TURN_DOMAIN ]]; then
    die "TURN_TLS_ENABLED=true needs TURN_DOMAIN in $ENV_FILE (the host name of the TURN/TLS certificate)"
  fi
  if [[ $VIGIA_REPAIR_ENABLED -eq 1 && $VIGIA_ENABLED -eq 0 ]]; then
    die "VIGIA_REPAIR_ENABLED=true needs VIGIA_ENABLED=true in $ENV_FILE"
  fi
  AI_DIR=$(env_or AGENTRING_AI_DIR "$HOME_DIR/agentring-ai")
  CEREBRO_DIR=$(env_or CEREBRO_DIR "$HOME_DIR/mcp-memory")
  CEREBRO_BIN=$CEREBRO_DIR/bin/mcp-memory
  # Without mcp-memory the vigia keeps its graph in local SQLite, so CEREBRO_ENABLED alone installs nothing.
  CEREBRO_SERVICE=0
  [[ $CEREBRO_ENABLED -eq 0 || ! -x $CEREBRO_BIN ]] || CEREBRO_SERVICE=1
  local path
  for path in "$REPO" "$HOME_DIR" "$AI_DIR" "$CEREBRO_DIR"; do
    [[ $path =~ ^/[A-Za-z0-9._/-]+$ ]] || die "unexpected characters in path $path"
  done
}

# render <template> [extra sed expressions...]: prints the template with every @NAME@ filled in.
render() {
  local src=$1 out
  shift
  out=$(sed \
    -e "s|@AGENTRING_USER@|$RUN_USER|g" -e "s|@HOME_DIR@|$HOME_DIR|g" -e "s|@REPO@|$REPO|g" -e "s|@DATA@|$DATA|g" \
    -e "s|@LIBEXEC@|$LIBEXEC|g" -e "s|@AI_DIR@|$AI_DIR|g" -e "s|@CEREBRO_DIR@|$CEREBRO_DIR|g" \
    -e "s|@HOST@|$HOST|g" -e "s|@PORT@|$PORT|g" -e "s|@VIGIA_PORT@|$VIGIA_PORT|g" \
    -e "s|@LIVEKIT_PORT@|$LIVEKIT_PORT|g" -e "s|@LIVEKIT_TCP_PORT@|$LIVEKIT_TCP_PORT|g" \
    -e "s|@LIVEKIT_UDP_START@|$LIVEKIT_UDP_START|g" -e "s|@LIVEKIT_UDP_END@|$LIVEKIT_UDP_END|g" \
    -e "s|@LIVEKIT_TURN_RELAY_START@|$LIVEKIT_TURN_RELAY_START|g" -e "s|@LIVEKIT_TURN_RELAY_END@|$LIVEKIT_TURN_RELAY_END|g" \
    -e "s|@TURN_UDP_PORT@|$TURN_UDP_PORT|g" -e "s|@TURN_TLS_PORT@|$TURN_TLS_PORT|g" -e "s|@TURN_DOMAIN@|$TURN_DOMAIN|g" \
    -e "s|@COTURN_RELAY_START@|$COTURN_RELAY_START|g" -e "s|@COTURN_RELAY_END@|$COTURN_RELAY_END|g" \
    -e "s|@LLM_PORT@|$LLM_PORT|g" -e "s|@STT_PORT@|$STT_PORT|g" -e "s|@CEREBRO_PORT@|$CEREBRO_PORT|g" \
    -e "s|@VOICE_LANGUAGE@|$VOICE_LANGUAGE|g" \
    "$@" "$src")
  if grep -qE '@[A-Z][A-Z0-9_]*@' <<<"$out"; then
    die "$src: no value for $(grep -oE '@[A-Z][A-Z0-9_]*@' <<<"$out" | sort -u | tr '\n' ' ')"
  fi
  printf '%s\n' "$out"
}

# render_to <template> <dest> <mode> <owner:group> [extra sed expressions...]
render_to() {
  local src=$1 dest=$2 mode=$3 owner=$4 tmp
  shift 4
  tmp=$(mktemp)
  render "$src" "$@" >"$tmp" || { rm -f "$tmp"; exit 1; }
  install -m "$mode" -o "${owner%%:*}" -g "${owner##*:}" "$tmp" "$dest"
  rm -f "$tmp"
}
