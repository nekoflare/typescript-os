#!/bin/sh
# What inf-eth0's callers may reach: the Internet, NATed out of the
# interface the default route is on, and nothing of this server's or of any
# private network. No mail (port 25) and at most 256 connections being
# opened at once a caller; callers don't reach each other. Run again
# whenever (it replaces its own rules): the service runs it as it starts.
# ip_forward is left as it is: forwarding has to be on.
set -eu
TAP=inf-eth0
NET=10.64.0.0/24
OUT=$(ip -4 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }')

# --remove: takes it all away again.
if [ "${1:-}" = --remove ]; then
  for c in FORWARD:INF-ETH0-FWD INPUT:INF-ETH0-IN; do
    iptables -D "${c%%:*}" -j "${c##*:}" 2>/dev/null || true
    iptables -F "${c##*:}" 2>/dev/null || true
    iptables -X "${c##*:}" 2>/dev/null || true
  done
  iptables -t nat -D POSTROUTING -s $NET -o "$OUT" -j MASQUERADE 2>/dev/null || true
  exit 0
fi

chain() {
  iptables -N "$1" 2>/dev/null || iptables -F "$1"
  iptables -C "$2" -j "$1" 2>/dev/null || iptables -I "$2" 1 -j "$1"
}

chain INF-ETH0-FWD FORWARD
iptables -A INF-ETH0-FWD -o $TAP -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
iptables -A INF-ETH0-FWD -o $TAP -j DROP
for d in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 \
         172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3; do
  iptables -A INF-ETH0-FWD -i $TAP -d $d -j DROP
done
iptables -A INF-ETH0-FWD -i $TAP -p tcp --dport 25 -j REJECT --reject-with tcp-reset
iptables -A INF-ETH0-FWD -i $TAP -p tcp --syn -m connlimit --connlimit-above 256 --connlimit-mask 32 -j REJECT
iptables -A INF-ETH0-FWD -i $TAP -o "$OUT" -j ACCEPT
iptables -A INF-ETH0-FWD -i $TAP -j DROP

# The server itself: its address there answers pings, and that's all.
chain INF-ETH0-IN INPUT
iptables -A INF-ETH0-IN -i $TAP -p icmp --icmp-type echo-request -d 10.64.0.1 -j ACCEPT
iptables -A INF-ETH0-IN -i $TAP -j DROP

iptables -t nat -C POSTROUTING -s $NET -o "$OUT" -j MASQUERADE 2>/dev/null ||
  iptables -t nat -A POSTROUTING -s $NET -o "$OUT" -j MASQUERADE
[ "$(cat /proc/sys/net/ipv4/ip_forward)" = 1 ] || echo "firewall.sh: net.ipv4.ip_forward is off" >&2
