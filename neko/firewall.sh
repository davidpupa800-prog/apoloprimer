#!/usr/bin/env bash
# Impide que el Brave de las salas llegue a la red interna del servidor
# (metadatos de la nube, red privada). Se puede ejecutar muchas veces.
set -u
SUB=172.31.0.0/16
rule() { iptables -C DOCKER-USER "$@" 2>/dev/null || iptables -I DOCKER-USER "$@"; }
iptables -L DOCKER-USER >/dev/null 2>&1 || exit 0
rule -s $SUB -d 169.254.0.0/16 -j DROP
for NET in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10; do
  rule -s $SUB -d $NET -m conntrack --ctstate NEW -j DROP
done
