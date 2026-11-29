#!/usr/bin/env bash
# Installs Tina on a fresh Ubuntu 22.04/24.04 server and keeps her running as a service.
# Run as root:   bash install.sh
# Safe to run again: it updates the code and restarts the service, and never touches .env or data.
set -euo pipefail

REPO="${TINA_REPO:-https://github.com/andyxover/gpt-ai-assistant.git}"
BRANCH="${TINA_BRANCH:-claude/upbeat-allen-69i70o}"
ROOT=/opt/tina
APP="$ROOT/tina"

[ "$(id -u)" = 0 ] || { echo "Please run as root (sudo bash install.sh)."; exit 1; }

echo "==> System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates >/dev/null

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  echo "==> Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi

echo "==> Service account"
id tina >/dev/null 2>&1 || useradd --system --home-dir "$ROOT" --shell /usr/sbin/nologin tina

echo "==> Code ($BRANCH)"
[ -d "$ROOT/.git" ] || git clone -q -b "$BRANCH" "$REPO" "$ROOT"
mkdir -p "$APP/data"
if [ ! -f "$APP/.env" ]; then cp "$APP/.env.example" "$APP/.env"; NEW_ENV=1; fi
chown -R tina:tina "$ROOT"
chmod 600 "$APP/.env"
chmod 700 "$APP/data"
as_tina() { runuser -u tina -- "$@"; }
as_tina git -C "$ROOT" fetch -q origin "$BRANCH"
# Fast-forward only: local edits to config files are kept, and the update stops with a clear error if they clash with new code.
as_tina git -C "$ROOT" merge -q --ff-only "origin/$BRANCH"
(cd "$APP" && as_tina npm ci --silent --no-audit --no-fund)

echo "==> Service"
install -m 644 "$APP/deploy/tina.service" /etc/systemd/system/tina.service
install -m 755 "$APP/deploy/tina" /usr/local/bin/tina
systemctl daemon-reload
systemctl enable -q tina

if [ "${NEW_ENV:-0}" = 1 ]; then
  cat <<MSG

Installed. Tina is not started yet because her keys are not on this server.
Next:
  1. Put the keys in place (either copy your existing file from your own computer, or edit it here):
       nano $APP/.env
  2. tina doctor      # check everything
  3. tina start       # start her; she restarts by herself after a crash or reboot
  4. tina logs        # watch what she is doing
MSG
else
  systemctl restart tina
  sleep 2
  systemctl --no-pager --lines=5 status tina || true
  echo; echo "Updated and restarted. 'tina logs' shows what she is doing."
fi
