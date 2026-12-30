#!/usr/bin/env bash
# runs on the vps (uploaded to /opt/ckauth by the deploy workflow): deploy.sh <api|web> <git sha>
# deploys one service without touching the other, so frontend and backend ship independently
set -euo pipefail

SERVICE=${1:?usage: deploy.sh <api|web> <git sha>}
TAG=${2:?usage: deploy.sh <api|web> <git sha>}

case "$SERVICE" in
  api) TAG_VAR=API_TAG ;;
  web) TAG_VAR=WEB_TAG ;;
  *) echo "unknown service: $SERVICE" >&2; exit 1 ;;
esac
[[ "$TAG" =~ ^[0-9a-f]{40}$ ]] || { echo "tag must be a full git sha" >&2; exit 1; }

# set only by scripts/checks/deploy.test.js
APP_DIR=${APP_DIR:-/opt/ckauth}
EDGE_DIR=${EDGE_DIR:-/opt/edge}

cd "$APP_DIR"

# the shell variable overrides .env for this run; .env is only updated once the release is healthy,
# so a failed deploy leaves .env describing what is actually running
export "$TAG_VAR=$TAG"

docker compose pull "$SERVICE"

if [ "$SERVICE" = api ]; then
  # the api deploys with --no-deps below, so its own dependencies have to be started here
  docker compose up -d --wait db redis
  # a failed migration stops here, while the old api is still serving
  docker compose run --rm migrate
fi

# --no-deps: leave the other service alone; --wait: fail unless the new container turns healthy
docker compose up -d --no-deps --wait "$SERVICE"
sed -i "s/^$TAG_VAR=.*/$TAG_VAR=$TAG/" .env

# publish the site config to the shared proxy. it's validated before it's published, since every site on this vps shares
# the proxy, and a bad file left in place would stop it at its next restart
edge() { docker compose -f "$EDGE_DIR/compose.yml" exec -T caddy "$@"; }
live="$EDGE_DIR/sites/ckauth.caddy"
check='' # this run's own folder
armed='' # set while a failure has to put the old file back
had_old=''

cleanup() {
  status=$?
  # nothing from here may stop it half way: not a failing command, not the ssh connection closing
  set +e
  trap '' HUP INT TERM PIPE
  restored=0
  if [ -n "$armed" ]; then
    if [ -n "$had_old" ]; then
      mv -f "$check/previous" "$live"
    else
      rm -f "$live"
    fi
    restored=$?
    # best effort: the proxy may still be running the config it had
    edge caddy reload --config /etc/caddy/Caddyfile
    [ "$status" -ne 0 ] || status=1
  fi
  # a restore that failed leaves the only copy of the old file in there
  if [ "$restored" -eq 0 ] && [ -n "$check" ]; then
    rm -rf "$check"
  fi
  if [ "$restored" -ne 0 ]; then
    if [ -n "$had_old" ]; then
      echo "COULD NOT PUT THE OLD SITE FILE BACK: it is $check/previous, move it to $live by hand" >&2
    else
      echo "COULD NOT REMOVE THE NEW SITE FILE: remove $live by hand" >&2
    fi
  elif [ -n "$armed" ]; then
    echo "the site file was not published: the one before is back" >&2
  fi
  exit "$status"
}
trap cleanup EXIT

# a new folder each time: a killed run's leftover can't be reused, and sites/*.caddy doesn't match it. it holds what the
# proxy would read with the new file in place: its Caddyfile as the running container has it (a single mounted file, so it
# can differ from the host's after a rename) and every site file, ours replaced
check=$(mktemp -d "$EDGE_DIR/sites/.check.XXXXXX")
edge cat /etc/caddy/Caddyfile > "$check/Caddyfile"
mkdir "$check/sites"
for site in "$EDGE_DIR"/sites/*.caddy; do
  if [ -e "$site" ]; then
    cp "$site" "$check/sites/"
  fi
done
cp ckauth.caddy "$check/sites/ckauth.caddy"
# caddy runs as root without the right to read other people's files, and mktemp's folder is private
chmod -R a+rX "$check"
# an import is read from beside the file naming it, so this validates the copies. a bad file stops here: the live one was
# never touched, and nothing is reloaded
edge caddy validate --config "/etc/caddy/sites/${check##*/}/Caddyfile"

# the old file, under a name the import doesn't match
if [ -e "$live" ]; then
  cp "$live" "$check/previous"
  chmod a+r "$check/previous"
  had_old=1
fi
armed=1
# the very copy that was validated. a rename: atomic, and works whoever owns the old file (only folder access is needed)
mv -f "$check/sites/ckauth.caddy" "$live"
edge caddy reload --config /etc/caddy/Caddyfile
# the new file is good and in use: nothing after this may undo it
armed=''

docker image prune -f
echo "deployed $SERVICE @ $TAG"
