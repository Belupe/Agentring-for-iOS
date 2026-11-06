#!/usr/bin/env bash
# Gives the agentring user read-only access to the GitHub repo with a deploy key of its own and
# clones it. It runs before the checkout (and its .env) exists, so it is fed from your machine,
# with the same values your .env has:
#
#   ssh <admin>@<HOST> "sudo env AGENTRING_USER=<user> AGENTRING_REPO=<owner/repo> bash -s" \
#     < deploy/native/setup-deploy-key.sh
#
# AGENTRING_CHECKOUT (optional) is where to clone; default: <user's home>/<repo name>.
# Idempotent: keeps the key, the Host block and the checkout that already exist.
# If GitHub doesn't accept the key yet, it prints the public key and exits with 2:
# add it to the repo as a read-only deploy key and run it again.
set -euo pipefail

die() { echo "setup-deploy-key.sh: $*" >&2; exit 1; }

readonly RUN_USER=${AGENTRING_USER:-}
readonly GITHUB_REPO=${AGENTRING_REPO:-}
[[ -n $RUN_USER ]] || die "AGENTRING_USER is not set (the user that will own the checkout)"
[[ $GITHUB_REPO =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "AGENTRING_REPO must be owner/repo on GitHub (got '$GITHUB_REPO')"
[[ $EUID -eq 0 ]] || die "run it as root (sudo)"
id "$RUN_USER" >/dev/null 2>&1 || die "user $RUN_USER does not exist"

HOME_DIR=$(getent passwd "$RUN_USER" | cut -d: -f6)
readonly HOME_DIR
readonly REPO=${AGENTRING_CHECKOUT:-$HOME_DIR/${GITHUB_REPO#*/}}
readonly KEY_NAME=agentring_ios_deploy
readonly KEY="$HOME_DIR/.ssh/$KEY_NAME"
readonly ALIAS=github.com-agentring
readonly URL="git@$ALIAS:$GITHUB_REPO.git"
# https://api.github.com/meta, "ssh_keys"
readonly GITHUB_HOST_KEY='github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'

as_user() { runuser -u "$RUN_USER" -- env HOME="$HOME_DIR" "$@"; }

install -d -m 0700 -o "$RUN_USER" -g "$RUN_USER" "$HOME_DIR/.ssh"

if [[ ! -f $KEY ]]; then
  as_user ssh-keygen -q -t ed25519 -N '' -C "$RUN_USER@$(hostname) $GITHUB_REPO deploy (read-only)" -f "$KEY"
  echo "Key generated: $KEY"
fi

config="$HOME_DIR/.ssh/config"
if ! { [[ -f $config ]] && grep -qx "Host $ALIAS" "$config"; }; then
  as_user touch "$config"
  chmod 0600 "$config"
  printf '\nHost %s\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/%s\n  IdentitiesOnly yes\n' "$ALIAS" "$KEY_NAME" \
    | as_user tee -a "$config" >/dev/null
  echo "Added Host $ALIAS to $config"
fi

known="$HOME_DIR/.ssh/known_hosts"
if ! { [[ -f $known ]] && grep -qF "$GITHUB_HOST_KEY" "$known"; }; then
  echo "$GITHUB_HOST_KEY" | as_user tee -a "$known" >/dev/null
  chmod 0600 "$known"
fi

instructions() {
  cat >&2 <<EOF

GitHub has not accepted the deploy key. Add this public key to $GITHUB_REPO as a
read-only deploy key and run the script again:

  $(cat "$KEY.pub")

  Web:  https://github.com/$GITHUB_REPO/settings/keys/new  (leave "Allow write access" unticked)
  API:  gh api repos/$GITHUB_REPO/keys -f title='$(hostname) agentring (read-only)' \\
          -f key='$(cat "$KEY.pub")' -F read_only=true
EOF
  exit 2
}

if [[ -d $REPO/.git ]]; then
  current=$(as_user git -C "$REPO" remote get-url origin)
  if [[ $current != "$URL" ]]; then
    as_user git -C "$REPO" remote set-url origin "$URL"
    echo "origin: $current -> $URL"
  fi
  as_user git -C "$REPO" fetch --quiet origin || instructions
  echo "OK  $REPO fetches from $URL"
elif [[ -e $REPO ]]; then
  die "$REPO exists but is not a git checkout"
else
  as_user git clone --quiet "$URL" "$REPO" || instructions
  echo "OK  $URL cloned into $REPO"
fi
echo "Next: upload .env with deploy/native/push-env.sh, then run sudo $REPO/deploy/native/install.sh"
