#!/usr/bin/env bash
# Trae cambios de GitHub y reconstruye si hubo algo nuevo. Lo llama cron.
set -uo pipefail
DIR=/opt/apoloprimer
cd "$DIR" || exit 0
bash "$DIR/neko/firewall.sh" || true
OLD=$(git rev-parse HEAD)
git fetch -q --depth 1 origin main || exit 0
NEW=$(git rev-parse origin/main)
cd "$DIR/neko"
if [ "$OLD" != "$NEW" ]; then
  git -C "$DIR" reset -q --hard origin/main
  install -m 755 "$DIR/neko/update.sh" /usr/local/bin/apoloprimer-update
  echo "$(date) actualizando $OLD -> $NEW"
  docker compose up -d --build --remove-orphans
else
  docker compose up -d >/dev/null 2>&1 || true
fi
