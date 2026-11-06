#!/usr/bin/env bash
# Copies the built vigia and the helpers to root's paths, where the agentring user can't change them.
# install.sh (VIGIA_REPAIR_ENABLED=true) and update.sh call it, as root.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd -P)"
readonly REPO
readonly TARGET=/opt/agentring-vigia

[[ $EUID -eq 0 ]] || { echo "vigia-sync.sh: run it as root" >&2; exit 1; }
[[ -f $REPO/vigia/dist/main.js ]] || { echo "vigia-sync.sh: the vigia is not built" >&2; exit 1; }

tmp=$(mktemp -d "$TARGET.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
cp -a "$REPO/vigia/dist" "$REPO/vigia/node_modules" "$REPO/vigia/web" "$REPO/vigia/package.json" "$tmp/"
chown -R root:root "$tmp"
chmod -R go-w,o-rwx "$tmp"
chgrp -R vigia "$tmp"
chmod 0750 "$tmp"
rm -rf "$TARGET.old"
[[ ! -e $TARGET ]] || mv "$TARGET" "$TARGET.old"
mv "$tmp" "$TARGET"
trap - EXIT
rm -rf "$TARGET.old"

install -m 0755 -o root -g root "$REPO/deploy/native/vigia-repair" /usr/local/libexec/vigia-repair
install -m 0755 -o root -g root "$REPO/deploy/native/vigia-approver" /usr/local/sbin/vigia-approver
