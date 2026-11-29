#!/usr/bin/env bash
# Installs Fina on a fresh Ubuntu 22.04/24.04 server and keeps her running as a service.
# Run as root:   bash install.sh
# Safe to run again: it updates the code and restarts the service, and never touches .env or data.
set -euo pipefail

REPO="${FINA_REPO:-https://github.com/andyxover/gpt-ai-assistant.git}"
BRANCH="${FINA_BRANCH:-ccr-d7ccbed8-29w8fd}"
ROOT=/opt/fina
APP="$ROOT/fina"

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
id fina >/dev/null 2>&1 || useradd --system --home-dir "$ROOT" --shell /usr/sbin/nologin fina

echo "==> Code ($BRANCH)"
[ -d "$ROOT/.git" ] || git clone -q -b "$BRANCH" "$REPO" "$ROOT"
mkdir -p "$APP/data"
if [ ! -f "$APP/.env" ]; then cp "$APP/.env.example" "$APP/.env"; NEW_ENV=1; fi
chown -R fina:fina "$ROOT"
chmod 600 "$APP/.env"
chmod 700 "$APP/data"
as_fina() { runuser -u fina -- "$@"; }
as_fina git -C "$ROOT" fetch -q origin "$BRANCH"
# Fast-forward only: local edits to config files are kept, and the update stops with a clear error if they clash with new code.
as_fina git -C "$ROOT" merge -q --ff-only "origin/$BRANCH"
(cd "$APP" && as_fina npm ci --silent --no-audit --no-fund)

echo "==> Service"
install -m 644 "$APP/deploy/fina.service" /etc/systemd/system/fina.service
install -m 755 "$APP/deploy/fina" /usr/local/bin/fina
systemctl daemon-reload
systemctl enable -q fina

if [ "${NEW_ENV:-0}" = 1 ]; then
  cat <<MSG

Installed. Fina is not started yet because her keys are not on this server.
Next:
  1. Put the keys in place (either copy your existing file from your own computer, or edit it here):
       nano $APP/.env
  2. fina doctor      # check everything
  3. fina start       # start her; she restarts by herself after a crash or reboot
  4. fina logs        # watch what she is doing
MSG
else
  systemctl restart fina
  sleep 2
  systemctl --no-pager --lines=5 status fina || true
  echo; echo "Updated and restarted. 'fina logs' shows what she is doing."
fi
