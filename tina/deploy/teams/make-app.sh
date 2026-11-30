#!/usr/bin/env bash
# Builds the Teams app package (tina-teams.zip) for the bot whose App ID is in .env.
# Run on the server as root:  bash /opt/tina/tina/deploy/teams/make-app.sh
# The zip is what an administrator uploads in the Teams admin centre.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ENV="$HERE/../../.env"
val() { { grep -E "^$1=" "$ENV" 2>/dev/null || true; } | head -1 | cut -d= -f2- | tr -d '[:space:]'; }
APP_ID="${1:-$(val TEAMS_APP_ID)}"
PUBLIC_URL="$(val TINA_PUBLIC_URL)"
[[ "$APP_ID" =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || { echo "TEAMS_APP_ID is not set in .env (or is not an ID like 00000000-0000-0000-0000-000000000000)."; exit 1; }
[[ "$PUBLIC_URL" =~ ^https:// ]] || { echo "TINA_PUBLIC_URL is not set in .env."; exit 1; }
OUT="${TINA_TEAMS_ZIP:-/tmp/tina-teams.zip}"
python3 - "$HERE" "$APP_ID" "$PUBLIC_URL" "$OUT" <<'PY'
import json, sys, zipfile
here, app_id, url, out = sys.argv[1:5]
text = open(f"{here}/manifest.template.json", encoding="utf8").read().replace("__APP_ID__", app_id.lower()).replace("__PUBLIC_URL__", url.rstrip("/"))
json.loads(text)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("manifest.json", text)
    z.write(f"{here}/color.png", "color.png")
    z.write(f"{here}/outline.png", "outline.png")
PY
chmod 644 "$OUT"
echo "Built $OUT"
