#!/usr/bin/env bash
# Apoloprimer · instala el navegador de salas en un servidor Ubuntu nuevo.
# Uso (como root):  curl -fsSL https://raw.githubusercontent.com/davidpupa800-prog/apoloprimer/main/neko/setup.sh | bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
REPO=https://github.com/davidpupa800-prog/apoloprimer
DIR=/opt/apoloprimer
LOG=/var/log/apoloprimer-setup.log
exec > >(tee -a "$LOG") 2>&1
echo "== Apoloprimer neko: instalación $(date) =="

apt-get update -y
apt-get install -y ca-certificates curl git iptables
command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh
systemctl enable --now docker

if [ -d "$DIR/.git" ]; then git -C "$DIR" fetch -q --depth 1 origin main && git -C "$DIR" reset -q --hard origin/main
else git clone -q --depth 1 "$REPO" "$DIR"; fi
cd "$DIR/neko"

# Memoria de intercambio por si el servidor va justo de RAM.
if ! swapon --show | grep -q .; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

IP=$(curl -fsS4 https://checkip.amazonaws.com || curl -fsS4 https://api.ipify.org)
IP=$(echo "$IP" | tr -d '[:space:]')
HOST="$(echo "$IP" | tr . -).sslip.io"
CPUS=$(nproc); MAX=$(( CPUS / 2 )); [ "$MAX" -lt 1 ] && MAX=1
cat > .env <<ENV
PUBLIC_IP=$IP
PUBLIC_HOST=$HOST
MAX_ROOMS=${MAX_ROOMS:-$MAX}
SUPABASE_URL=https://pcoqmeswfkupumsqhwmq.supabase.co
SUPABASE_ANON_KEY=sb_publishable_rqlzEZc2GsesqXmQGpvmqQ_JuW5tKBC
ALLOWED_ORIGINS=https://apoloprimer-production.up.railway.app,https://apoloprimer.com,https://www.apoloprimer.com
CONF_DIR=$DIR/neko
ENV

docker network inspect apolo-neko >/dev/null 2>&1 || docker network create \
  --subnet 172.31.0.0/16 -o com.docker.network.bridge.enable_icc=false apolo-neko

# Cortafuegos del sistema, si está activo.
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp; ufw allow 443/tcp; ufw allow 443/udp
  ufw allow 52000:52049/udp; ufw allow 52000:52049/tcp
fi

bash "$DIR/neko/firewall.sh"
docker pull ghcr.io/m1k1o/neko/brave:latest
docker compose up -d --build --remove-orphans

# Actualización automática: cada 5 min trae los cambios de GitHub.
install -m 755 "$DIR/neko/update.sh" /usr/local/bin/apoloprimer-update
cat > /etc/cron.d/apoloprimer <<CRON
*/5 * * * * root /usr/local/bin/apoloprimer-update >> /var/log/apoloprimer-update.log 2>&1
@reboot root sleep 20 && /usr/local/bin/apoloprimer-update >> /var/log/apoloprimer-update.log 2>&1
17 4 * * 1 root docker pull -q ghcr.io/m1k1o/neko/brave:latest >/dev/null 2>&1
CRON

echo "== Listo: https://$HOST/health =="
