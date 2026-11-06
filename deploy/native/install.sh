#!/usr/bin/env bash
# Native install of the agentring relay and LiveKit, plus whatever the .env switches on.
# Run on the server from the checkout (see setup-deploy-key.sh), as root:
#
#   sudo <checkout>/deploy/native/install.sh [--email ADDRESS]
#
# Everything comes from <checkout>/.env, uploaded beforehand with deploy/native/push-env.sh
# (template: .env.example): the run user, addresses, ports and these switches (true/false):
#
#   VIGIA_ENABLED         (default true)  the vigia, agentring-vigia.service
#   VIGIA_REPAIR_ENABLED  (default false) repairs with Claude: vigia user, /opt/agentring-vigia,
#                         /etc/agentring/vigia.env, the root helper on /run/vigia-repair.sock, its
#                         policy file /etc/agentring/vigia-repair.json and the drop-in that moves the
#                         vigia off the agentring user. Needs ANTHROPIC_API_KEY_FILE to exist.
#   VOICE_AI_ENABLED      (default true)  the local voice AI (agentring-llm, agentring-agent;
#                         agentring-stt only if a whisper-server was given, and left stopped):
#                         builds llama.cpp without AVX, downloads the models and creates the venv
#                         with ai-build.sh.
#   TURN_TLS_ENABLED      (default false) TURN over TLS with coturn (agentring-coturn.service):
#                         installs coturn, certbot and python3-certbot-dns-cloudflare with apt,
#                         creates the secret shared with LiveKit and gets a Let's Encrypt
#                         certificate for TURN_DOMAIN over DNS-01. Needs TURN_DOMAIN, ACME_EMAIL (or
#                         --email) for the first certificate, and a Cloudflare token in
#                         /etc/letsencrypt/cloudflare-agentring.ini, CLOUDFLARE_API_TOKEN or typed in.
#   CEREBRO_ENABLED       (default true)  the vigia's knowledge graph. cerebro.service is installed only
#                         when mcp-memory is in CEREBRO_DIR; without it the graph is a local SQLite file.
#
# A part switched off is stopped and disabled, and its units are removed.
# Idempotent: keeps keys, .env, certificate and data; renders the templates again, rebuilds the
# relay and the vigia, reinstalls the units and restarts the services.
set -euo pipefail
umask 077

SCRIPT=install.sh
# shellcheck source-path=SCRIPTDIR source=lib.sh disable=SC2034
source "$(dirname "$0")/lib.sh"

readonly CF_CREDENTIALS=/etc/letsencrypt/cloudflare-agentring.ini
readonly CERT_HOOK=/etc/letsencrypt/renewal-hooks/deploy/agentring-coturn
readonly POLICY_FILE=/etc/agentring/vigia-repair.json
readonly NODE_BIN=/usr/bin/node
readonly NODE_MIN=22.13
readonly UNITS=/etc/systemd/system

readonly LIVEKIT_VERSION=1.13.10
# From https://github.com/livekit/livekit/releases/download/v1.13.10/checksums.txt
readonly LIVEKIT_SHA256=c25a3e45fb922e9a93c6443d10c0ed041ba64342097e38632331736630283165
readonly LIVEKIT_BIN=/usr/local/bin/livekit-server

EMAIL=${ACME_EMAIL:-}
while [[ $# -gt 0 ]]; do
  case $1 in
    --email) EMAIL=${2:?--email needs an address}; shift 2 ;;
    --turn-tls) die "--turn-tls is now TURN_TLS_ENABLED=true in .env" ;;
    --ai) die "--ai is now VOICE_AI_ENABLED=true in .env" ;;
    --repair) die "--repair is now VIGIA_REPAIR_ENABLED=true in .env" ;;
    *) die "unknown argument $1 (see the header of $0)" ;;
  esac
done

[[ $EUID -eq 0 ]] || die "run it as root (sudo $0)"
load_config
as_user() { runuser -u "$RUN_USER" -- env HOME="$HOME_DIR" "$@"; }

for cmd in curl sha256sum tar openssl ip ss systemctl runuser npm git getent; do
  command -v "$cmd" >/dev/null || die "missing command: $cmd"
done
# Without this group the vigia unit doesn't start (SupplementaryGroups=docker).
if [[ $VIGIA_ENABLED -eq 1 ]]; then
  getent group docker >/dev/null || die "the docker group the vigia uses does not exist"
fi

# --- .env --------------------------------------------------------------------
chown "$RUN_USER:$RUN_USER" "$ENV_FILE"
chmod 0600 "$ENV_FILE"
public_url=$(env_get AGENTRING_PUBLIC_URL)
[[ $public_url =~ ^https://[A-Za-z0-9.-]+$ ]] || die "AGENTRING_PUBLIC_URL in $ENV_FILE must be https://<host>"
if [[ $VIGIA_ENABLED -eq 1 ]]; then
  for name in VIGIA_HOOK_SECRET VIGIA_API_KEY VIGIA_BRAIN_TOKEN; do
    [[ -n "$(env_get "$name")" ]] || echo "WARNING: $name is empty in $ENV_FILE: those routes will answer 503" >&2
  done
fi
email_enabled=$(env_bool VIGIA_EMAIL_ENABLED false)
if [[ $email_enabled -eq 1 && $VIGIA_ENABLED -eq 1 && -z "$(env_get SMTP2GO_API_KEY)" ]]; then
  smtp_key=$(env_get SMTP2GO_API_KEY_FILE)
  if [[ -z $smtp_key ]]; then
    echo "WARNING: VIGIA_EMAIL_ENABLED=true but SMTP2GO_API_KEY_FILE is empty in $ENV_FILE: the vigia won't start" >&2
  elif [[ ! -s $smtp_key ]]; then
    echo "WARNING: $smtp_key (SMTP2GO_API_KEY_FILE) is missing or empty: the vigia won't start with VIGIA_EMAIL_ENABLED=true" >&2
  fi
fi
# The key must be root:vigia 0440, so the group has to exist before the key can be stored.
ensure_vigia_user() {
  getent group vigia >/dev/null || groupadd --system vigia
  id vigia >/dev/null 2>&1 || useradd --system --gid vigia --no-create-home --home-dir /var/lib/vigia --shell /usr/sbin/nologin vigia
  usermod -aG docker,adm vigia
  install -d -m 0750 -o root -g vigia /etc/agentring
}
if [[ $VIGIA_REPAIR_ENABLED -eq 1 ]]; then
  ensure_vigia_user
  anthropic_key=$(env_get ANTHROPIC_API_KEY_FILE)
  [[ $anthropic_key == /* ]] \
    || die "VIGIA_REPAIR_ENABLED=true needs ANTHROPIC_API_KEY_FILE in $ENV_FILE set to an absolute path, e.g. /etc/agentring/anthropic-api-key"
  if [[ ! -s $anthropic_key ]]; then
    die "$anthropic_key (ANTHROPIC_API_KEY_FILE) is missing or empty. Store your Anthropic API key there, then run install.sh again:
  sudo install -m 0440 -o root -g vigia /dev/stdin $anthropic_key
  (paste the key, press Enter, then Ctrl-D)"
  fi
  if [[ "$(stat -c '%U:%G %a' "$anthropic_key")" != "root:vigia 440" ]]; then
    die "$anthropic_key (ANTHROPIC_API_KEY_FILE) must be owned root:vigia with mode 0440. Fix it with:
  sudo chown root:vigia $anthropic_key && sudo chmod 0440 $anthropic_key"
  fi
fi
EMAIL=${EMAIL:-$(env_get ACME_EMAIL)}
CLOUDFLARE_API_TOKEN=${CLOUDFLARE_API_TOKEN:-$(env_get CLOUDFLARE_API_TOKEN)}
CERT_LIVE=/etc/letsencrypt/live/$TURN_DOMAIN
if [[ $TURN_TLS_ENABLED -eq 1 && ! -d $CERT_LIVE && -z $EMAIL ]]; then
  die "TURN_TLS_ENABLED=true and no certificate yet: set ACME_EMAIL in $ENV_FILE (or pass --email) for Let's Encrypt"
fi
if [[ $CEREBRO_ENABLED -eq 1 && $CEREBRO_SERVICE -eq 0 ]]; then
  echo "No mcp-memory at $CEREBRO_BIN: cerebro.service is not installed and the vigia's graph uses local SQLite"
fi

# --- Node --------------------------------------------------------------------
[[ -x $NODE_BIN ]] || die "$NODE_BIN not found (the units run it by absolute path)"
node_version=$("$NODE_BIN" -p 'process.versions.node')
if ! printf '%s\n%s\n' "$NODE_MIN" "$node_version" | sort -V -C; then
  die "Node $node_version is too old: the relay needs >= $NODE_MIN (node:sqlite)"
fi
echo "Node $node_version at $NODE_BIN"

# --- Ports (skipped when the service is already ours and running) ------------
require_free_tcp() {
  if [[ -n "$(ss -Hltn "sport = :$1")" ]]; then
    die "TCP port $1 is taken: $(ss -Hltnp "sport = :$1")"
  fi
}
require_free_udp_range() {
  if [[ -n "$(ss -Hlun "( sport >= :$1 and sport <= :$2 )")" ]]; then
    die "part of the UDP range $1-$2 ($3) is taken"
  fi
}
systemctl is-active --quiet agentring-relay || require_free_tcp "$PORT"
if [[ $VIGIA_ENABLED -eq 1 ]]; then
  systemctl is-active --quiet agentring-vigia || require_free_tcp "$VIGIA_PORT"
fi
if ! systemctl is-active --quiet livekit; then
  require_free_tcp "$LIVEKIT_PORT"
  require_free_tcp "$LIVEKIT_TCP_PORT"
  require_free_udp_range "$LIVEKIT_UDP_START" "$LIVEKIT_UDP_END" "LiveKit media"
  require_free_udp_range "$TURN_UDP_PORT" "$TURN_UDP_PORT" "TURN/UDP"
fi
if [[ $TURN_TLS_ENABLED -eq 1 ]] && ! systemctl is-active --quiet agentring-coturn; then
  require_free_tcp "$TURN_TLS_PORT"
  require_free_udp_range "$COTURN_RELAY_START" "$COTURN_RELAY_END" "coturn relay"
fi
if [[ $VOICE_AI_ENABLED -eq 1 ]]; then
  systemctl is-active --quiet agentring-llm || require_free_tcp "$LLM_PORT"
  systemctl is-active --quiet agentring-stt || require_free_tcp "$STT_PORT"
fi
if [[ $CEREBRO_SERVICE -eq 1 ]]; then
  systemctl is-active --quiet cerebro || require_free_tcp "$CEREBRO_PORT"
fi

# --- Directories -------------------------------------------------------------
install -d -m 0700 -o "$RUN_USER" -g "$RUN_USER" "$DATA" "$DATA/relay" "$DATA/secrets" "$DATA/livekit" "$DATA/vigia"
# Keeps data/ out of `git status` without touching the repo's .gitignore.
exclude="$REPO/.git/info/exclude"
if [[ -f $exclude ]] && ! grep -qx '/data/' "$exclude"; then
  echo '/data/' >> "$exclude"
fi

# --- LiveKit key pair (made here, never leaves the server) --------------------
keys="$DATA/livekit/keys.yaml"
secret_file="$DATA/secrets/livekit-api-secret"
if [[ ! -s $keys ]]; then
  key="lk_$(openssl rand -hex 6)"
  secret="$(openssl rand -base64 64 | tr -d '/+=\n' | cut -c1-48)"
  printf '%s: %s\n' "$key" "$secret" > "$keys"
  printf '%s' "$secret" > "$secret_file"
  unset secret
  echo "LiveKit key generated: $key"
fi
key=$(cut -d: -f1 "$keys")
[[ $key =~ ^[A-Za-z0-9_-]+$ ]] || die "unexpected key id in $keys"
if [[ ! -s $secret_file ]]; then
  # keys.yaml is still there but the relay's copy isn't: rebuild it from keys.yaml.
  cut -d' ' -f2- "$keys" | tr -d '\n' > "$secret_file"
fi
chown "$RUN_USER:$RUN_USER" "$keys" "$secret_file"
chmod 0600 "$keys"            # LiveKit refuses a key_file others can read
chmod 0400 "$secret_file"

# --- TURN/TLS: coturn + certificate (DNS-01, so ports 80 and 443 can stay with a reverse proxy) --
if [[ $TURN_TLS_ENABLED -eq 1 ]]; then
  # The package's coturn.service would start on install on 0.0.0.0:3478 and clash with
  # LiveKit's TURN. It is masked before installing; agentring-coturn replaces it.
  systemctl mask coturn.service >/dev/null 2>&1
  if ! dpkg -s coturn certbot python3-certbot-dns-cloudflare >/dev/null 2>&1; then
    echo "Installing coturn, certbot and python3-certbot-dns-cloudflare (apt)"
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      coturn certbot python3-certbot-dns-cloudflare
  fi
  systemctl stop coturn.service >/dev/null 2>&1 || true
  install -d -m 0700 -o "$RUN_USER" -g "$RUN_USER" "$DATA/coturn"

  install -d -m 0755 -o root -g root /etc/letsencrypt
  if [[ ! -s $CF_CREDENTIALS ]]; then
    token=${CLOUDFLARE_API_TOKEN:-}
    if [[ -z $token && -t 0 ]]; then
      read -rsp "Cloudflare API token (Zone:DNS:Edit on the zone of $TURN_DOMAIN): " token
      echo
    fi
    [[ -n $token ]] || die "no Cloudflare token: set CLOUDFLARE_API_TOKEN or create $CF_CREDENTIALS"
    (umask 077; printf 'dns_cloudflare_api_token = %s\n' "$token" > "$CF_CREDENTIALS")
    unset token
    echo "Wrote $CF_CREDENTIALS"
  fi
  chown root:root "$CF_CREDENTIALS"
  chmod 0600 "$CF_CREDENTIALS"

  install -d -m 0755 -o root -g root "$(dirname "$CERT_HOOK")"
  render_to "$HERE/turn-cert-deploy.sh" "$CERT_HOOK" 0755 root:root

  if [[ ! -d $CERT_LIVE ]]; then
    certbot certonly --non-interactive --agree-tos --email "$EMAIL" \
      --dns-cloudflare --dns-cloudflare-credentials "$CF_CREDENTIALS" \
      --dns-cloudflare-propagation-seconds 30 \
      --cert-name "$TURN_DOMAIN" -d "$TURN_DOMAIN" --key-type ecdsa
  fi
  # The hook only runs on issue or renewal: copy now so every run leaves the files current.
  install -m 0600 -o "$RUN_USER" -g "$RUN_USER" "$CERT_LIVE/fullchain.pem" "$DATA/coturn/turn.crt"
  install -m 0600 -o "$RUN_USER" -g "$RUN_USER" "$CERT_LIVE/privkey.pem" "$DATA/coturn/turn.key"

  # Shared secret: coturn has it in its config and LiveKit reads it from a file to sign credentials.
  turn_secret_file="$DATA/livekit/turn-secret"
  if [[ ! -s $turn_secret_file ]]; then
    openssl rand -hex 32 | tr -d '\n' > "$turn_secret_file"
    echo "TURN secret generated"
  fi
  chown "$RUN_USER:$RUN_USER" "$turn_secret_file"
  chmod 0600 "$turn_secret_file"     # LiveKit refuses a secret_file others can read
  turn_secret=$(cat "$turn_secret_file")
  [[ $turn_secret =~ ^[0-9a-f]{64}$ ]] || die "unexpected secret in $turn_secret_file"
  render_to "$HERE/turnserver.conf" "$DATA/coturn/turnserver.conf" 0600 "$RUN_USER:$RUN_USER" \
    -e "s|@TURN_SECRET@|$turn_secret|g"
  unset turn_secret
fi

# --- livekit.yaml --------------------------------------------------------------
tls_lines=(-e '/^  #TLS /d')
[[ $TURN_TLS_ENABLED -eq 0 ]] || tls_lines=(-e 's/^  #TLS /  /')
render_to "$HERE/livekit.yaml" "$DATA/livekit/livekit.yaml" 0600 "$RUN_USER:$RUN_USER" \
  -e "s|@LIVEKIT_API_KEY@|$key|g" "${tls_lines[@]}"

# --- LIVEKIT_API_KEY in .env -----------------------------------------------------
if [[ -z "$(env_get LIVEKIT_API_KEY)" ]]; then
  if grep -q '^LIVEKIT_API_KEY=' "$ENV_FILE"; then
    sed -i "s|^LIVEKIT_API_KEY=.*|LIVEKIT_API_KEY=$key|" "$ENV_FILE"
  else
    echo "LIVEKIT_API_KEY=$key" >> "$ENV_FILE"
  fi
  echo "LIVEKIT_API_KEY written to $ENV_FILE"
elif [[ "$(env_get LIVEKIT_API_KEY)" != "$key" ]]; then
  echo "WARNING: LIVEKIT_API_KEY in $ENV_FILE is not $key (the key in $keys)" >&2
fi

# --- Build the relay and the vigia ----------------------------------------------
echo "Building the relay (npm ci && npm run build)"
as_user bash -c 'cd "$1" && npm ci --no-audit --no-fund && npm run build' _ "$REPO/relay"
if [[ $VIGIA_ENABLED -eq 1 ]]; then
  echo "Building the vigia (npm ci && npm run build)"
  as_user bash -c 'cd "$1" && npm ci --no-audit --no-fund && npm run build' _ "$REPO/vigia"
fi

# --- Units ------------------------------------------------------------------------
install_unit() { render_to "$HERE/$1" "$UNITS/$1" 0644 root:root; }
remove_unit() {
  [[ -f $UNITS/$1 ]] || return 0
  systemctl disable --now "$1" >/dev/null 2>&1 || true
  rm -f "$UNITS/$1"
  echo "Removed $1 (${2:-switched off in $ENV_FILE})"
}

# --- Repairs with Claude (VIGIA_REPAIR_ENABLED) ----------------------------------
# A user of its own, code and secrets in root's paths, and only the vigia's settings in its environment.
install_repair() {
  local cmd
  for cmd in python3 openssl docker; do
    command -v "$cmd" >/dev/null || die "missing command $cmd, which the helper needs"
  done
  docker compose version >/dev/null || die "missing the docker compose plugin, which the helper needs"
  ensure_vigia_user
  install -d -m 0750 -o root -g vigia /etc/agentring/vigia /opt/agentring-vigia
  install -d -m 0700 -o vigia -g vigia /var/lib/vigia

  # Whatever each *_FILE points to is copied: agentring no longer shares those files with the vigia.
  local env_tmp name value base
  env_tmp=$(mktemp)
  grep -E '^(HOST|PORT|LANGUAGE|VIGIA_[A-Z0-9_]*|SMTP2GO_[A-Z0-9_]*|CEREBRO_[A-Z0-9_]*|ANTHROPIC_API_KEY_FILE)=' "$ENV_FILE" >"$env_tmp" || true
  # These overrides exist for tests: the helper always uses its fixed paths, so the vigia must too.
  sed -i -E '/^(VIGIA_DATA_DIR|VIGIA_REPAIR_POLICY_FILE|VIGIA_REPAIR_SOCKET|VIGIA_APPROVERS_FILE)=/d' "$env_tmp"
  echo 'VIGIA_DATA_DIR=/var/lib/vigia' >>"$env_tmp"
  echo "AGENTRING_CHECKOUT=$REPO" >>"$env_tmp"
  grep -q '^VIGIA_RELAY_API_KEY_FILE=.' "$env_tmp" || { sed -i '/^VIGIA_RELAY_API_KEY_FILE=/d' "$env_tmp"; echo "VIGIA_RELAY_API_KEY_FILE=$DATA/relay/api_key" >>"$env_tmp"; }
  while IFS='=' read -r name value; do
    [[ -n $value && -f $value && $value != /etc/agentring/* ]] || continue
    base=$(basename "$value")
    install -m 0440 -o root -g vigia "$value" "/etc/agentring/vigia/$base"
    sed -i "s|^$name=.*|$name=/etc/agentring/vigia/$base|" "$env_tmp"
  done < <(grep -E '^[A-Z0-9_]+_FILE=' "$env_tmp")
  install -m 0640 -o root -g vigia "$env_tmp" /etc/agentring/vigia.env
  rm -f "$env_tmp"
  [[ -f /etc/agentring/approvers.json ]] || { echo '{"devices":[],"allow_access_page":false}' | install -m 0640 -o root -g vigia /dev/stdin /etc/agentring/approvers.json; }
  # The helper's policy: written once with this install's user and home, then the operator's to extend.
  if [[ ! -f $POLICY_FILE ]]; then
    printf '{\n  "run_as": "%s",\n  "projects_dir": "%s",\n  "protected": {"units": [], "containers": [], "paths": []}\n}\n' \
      "$RUN_USER" "$HOME_DIR" | install -m 0644 -o root -g root /dev/stdin "$POLICY_FILE"
    echo "Wrote $POLICY_FILE (add your own protected units, containers and paths there)"
  fi

  # Only once: from then on the live database is the one in /var/lib/vigia.
  local old_data
  old_data=$(env_or VIGIA_DATA_DIR "$DATA/vigia")
  if [[ -z "$(ls -A /var/lib/vigia)" && -d $old_data ]]; then
    systemctl stop agentring-vigia.service || true
    cp -a "$old_data/." /var/lib/vigia/
    chown -R vigia:vigia /var/lib/vigia
  fi

  "$HERE/vigia-sync.sh"
  install -m 0644 -o root -g root "$HERE/vigia-repair.socket" "$UNITS/vigia-repair.socket"
  install_unit vigia-repair@.service
  install -d -m 0755 -o root -g root "$UNITS/agentring-vigia.service.d"
  install -m 0644 -o root -g root "$HERE/agentring-vigia-isolated.conf" "$UNITS/agentring-vigia.service.d/isolated.conf"
  systemctl daemon-reload
  systemctl enable --now vigia-repair.socket
}

remove_repair() {
  [[ -f $UNITS/vigia-repair.socket || -f $UNITS/agentring-vigia.service.d/isolated.conf ]] || return 0
  systemctl disable --now vigia-repair.socket >/dev/null 2>&1 || true
  rm -f "$UNITS/vigia-repair.socket" "$UNITS/vigia-repair@.service" "$UNITS/agentring-vigia.service.d/isolated.conf"
  systemctl daemon-reload
  echo "Removed the repair helper (VIGIA_REPAIR_ENABLED=false). The vigia runs as $RUN_USER again, with" \
    "$DATA/vigia: its data since the switch is still in /var/lib/vigia." >&2
}

# --- LiveKit binary ----------------------------------------------------------------
if [[ -x $LIVEKIT_BIN ]] && "$LIVEKIT_BIN" --version 2>/dev/null | grep -Fq "$LIVEKIT_VERSION"; then
  echo "livekit-server $LIVEKIT_VERSION is already installed"
else
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  tarball="livekit_${LIVEKIT_VERSION}_linux_amd64.tar.gz"
  curl -fsSL --retry 3 -o "$tmp/$tarball" \
    "https://github.com/livekit/livekit/releases/download/v${LIVEKIT_VERSION}/$tarball"
  echo "$LIVEKIT_SHA256  $tmp/$tarball" | sha256sum -c --quiet - || die "the checksum of $tarball does not match"
  tar -xzf "$tmp/$tarball" -C "$tmp" livekit-server
  install -m 0755 -o root -g root "$tmp/livekit-server" "$LIVEKIT_BIN"
  echo "livekit-server $LIVEKIT_VERSION installed at $LIVEKIT_BIN"
fi

install -d -m 0755 -o root -g root "$LIBEXEC"
install -m 0755 -o root -g root "$HERE/wait-for-ip.sh" "$LIBEXEC/wait-for-ip"
install -m 0755 -o root -g root "$HERE/env-defaults.sh" "$LIBEXEC/env-defaults"
install_unit livekit.service
install_unit agentring-relay.service
if [[ $VIGIA_ENABLED -eq 1 ]]; then
  install_unit agentring-vigia.service
else
  remove_repair
  remove_unit agentring-vigia.service
fi
if [[ $TURN_TLS_ENABLED -eq 1 ]]; then
  install_unit agentring-coturn.service
else
  remove_unit agentring-coturn.service
  rm -f "$CERT_HOOK"
fi
systemctl daemon-reload
systemctl enable livekit.service agentring-relay.service
systemctl restart livekit.service
systemctl restart agentring-relay.service
if [[ $VIGIA_ENABLED -eq 1 ]]; then
  systemctl enable agentring-vigia.service
fi
if [[ $TURN_TLS_ENABLED -eq 1 ]]; then
  systemctl enable agentring-coturn.service
  systemctl restart agentring-coturn.service
fi

if [[ $VOICE_AI_ENABLED -eq 1 ]]; then
  as_user env AI_DIR="$AI_DIR" VOICE_LANGUAGE="$VOICE_LANGUAGE" \
    WHISPER_SERVER_BIN="$(env_get WHISPER_SERVER_BIN)" WHISPER_MODEL="$(env_get WHISPER_MODEL)" "$HERE/ai-build.sh"
  if [[ -x $AI_DIR/whisper/whisper-server && -s $AI_DIR/whisper/model.bin ]]; then
    install_unit agentring-stt.service
  else
    remove_unit agentring-stt.service
  fi
  install_unit agentring-llm.service
  install_unit agentring-agent.service
  systemctl daemon-reload
  systemctl enable agentring-llm.service agentring-agent.service
  systemctl restart agentring-llm.service
else
  for unit in agentring-agent.service agentring-llm.service agentring-stt.service; do
    remove_unit "$unit"
  done
fi

if [[ $CEREBRO_SERVICE -eq 1 ]]; then
  install_unit cerebro.service
  systemctl daemon-reload
  systemctl enable cerebro.service
  systemctl restart cerebro.service
elif [[ $CEREBRO_ENABLED -eq 1 ]]; then
  remove_unit cerebro.service "no mcp-memory at $CEREBRO_BIN"
else
  remove_unit cerebro.service
fi
systemctl daemon-reload

# --- Checks -------------------------------------------------------------------------
check() {
  local name=$1 unit=$2; shift 2
  for _ in $(seq 1 30); do
    if "$@" >/dev/null 2>&1; then
      echo "OK    $name"
      return 0
    fi
    sleep 1
  done
  echo "FAIL  $name  (journalctl -u $unit -n 50 --no-pager)" >&2
  return 1
}
status=0
check "LiveKit http://$HOST:$LIVEKIT_PORT/" livekit \
  curl -fsS --max-time 2 "http://$HOST:$LIVEKIT_PORT/" || status=1
check "relay http://$HOST:$PORT/healthz" agentring-relay \
  curl -fsS --max-time 2 "http://$HOST:$PORT/healthz" || status=1
check "TURN/UDP listening on $HOST:$TURN_UDP_PORT" livekit \
  bash -c '[[ -n "$(ss -Hlun "src $1 and sport = :$2")" ]]' _ "$HOST" "$TURN_UDP_PORT" || status=1
if [[ $TURN_TLS_ENABLED -eq 1 ]]; then
  # A handshake verified against the TURN name: tests the listener and the certificate.
  check "TURN/TLS (coturn) $HOST:$TURN_TLS_PORT ($TURN_DOMAIN)" agentring-coturn \
    bash -c 'openssl s_client -connect "$1" -servername "$2" -verify_return_error </dev/null' _ \
    "$HOST:$TURN_TLS_PORT" "$TURN_DOMAIN" || status=1
fi
if [[ $VIGIA_ENABLED -eq 1 ]]; then
  if [[ $VIGIA_REPAIR_ENABLED -eq 1 ]]; then
    install_repair
  else
    remove_repair
  fi
  # After the relay: the vigia reads data/relay/api_key at startup and the relay creates it on first start.
  systemctl restart agentring-vigia.service
  check "vigia http://$HOST:$VIGIA_PORT/healthz" agentring-vigia \
    curl -fsS --max-time 2 "http://$HOST:$VIGIA_PORT/healthz" || status=1
fi
if [[ $VOICE_AI_ENABLED -eq 1 ]]; then
  # After the relay: the agent reads data/relay/api_key at startup.
  systemctl restart agentring-agent.service
  check "LLM http://$HOST:$LLM_PORT/health" agentring-llm \
    curl -fsS --max-time 2 "http://$HOST:$LLM_PORT/health" || status=1
  check "voice agent running" agentring-agent systemctl is-active agentring-agent || status=1
fi
if [[ $CEREBRO_SERVICE -eq 1 ]]; then
  check "cerebro running" cerebro systemctl is-active cerebro || status=1
fi
[[ $status -eq 0 ]] || exit 1

echo
echo "Daemon API key: sudo cat $DATA/relay/api_key"
echo "Public URL:     $public_url"
echo "TURN/UDP:       forward UDP $TURN_UDP_PORT on your router to $HOST:$TURN_UDP_PORT"
if [[ $TURN_TLS_ENABLED -eq 1 ]]; then
  echo "TURN/TLS:       turns:$TURN_DOMAIN:$TURN_TLS_PORT (coturn): forward TCP $TURN_TLS_PORT to $HOST:$TURN_TLS_PORT"
fi
if [[ $VIGIA_ENABLED -eq 1 ]]; then
  echo "vigia:          http://$HOST:$VIGIA_PORT (monitoring webhooks: $REPO/docs/deploy-native.md)"
fi
echo "Next: publish the relay and LiveKit through your tunnel or reverse proxy, see $REPO/docs/deploy-native.md"
