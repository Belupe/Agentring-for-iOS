#!/bin/sh
# certbot deploy hook for coturn's TURN/TLS certificate. install.sh renders this template and installs it
# as /etc/letsencrypt/renewal-hooks/deploy/agentring-coturn, so certbot runs it after issuing or renewing
# any certificate: it only acts on ours. It copies the certificate where agentring-coturn.service can read
# it (@AGENTRING_USER@, 0600) and restarts coturn, which only loads it at startup. LiveKit doesn't use the
# certificate, so it isn't restarted and calls over UDP aren't cut.
set -eu

[ "${RENEWED_LINEAGE:-}" = /etc/letsencrypt/live/@TURN_DOMAIN@ ] || exit 0
dest=@DATA@/coturn

install -m 0600 -o @AGENTRING_USER@ -g @AGENTRING_USER@ "$RENEWED_LINEAGE/fullchain.pem" "$dest/turn.crt"
install -m 0600 -o @AGENTRING_USER@ -g @AGENTRING_USER@ "$RENEWED_LINEAGE/privkey.pem" "$dest/turn.key"
# try-restart: doesn't start coturn if it was stopped on purpose.
systemctl try-restart agentring-coturn.service
