#!/bin/sh
# What the rack's uplink (the tap inf-eth0: the server is 10.64.255.1 and
# fd64:ffff::1 there) may reach: the Internet, NATed out of the interface
# the default route is on, and nothing of this server's (but pings of
# 10.64.255.1, and IPv6's neighbour discovery) or of any private network.
# No mail (port 25), and at most 4096 connections being opened at once
# (what the ISP's routers NAT behind 10.64.255.2: each caller's are
# limited there). What reaches it: what the daemon forwards to a router
# there (INF-ETH0-DNAT, whose rules it keeps), and over IPv6 what's routed
# to the rack: its NAT64 prefix and callers' own addresses (no mail there
# either); which callers it's let in to, the rack's access server decides. Run again whenever (it
# replaces its own rules): the service runs it as it starts. ip_forward
# and IPv6's forwarding are left as they are: they have to be on.
set -eu
TAP=inf-eth0
NET=10.64.255.0/24
HOST=10.64.255.1
HOST6=fd64:ffff::1
# What came before the rack (the access server's callers on the tap).
OLD_NET=10.64.0.0/24
dev() { ip "$1" route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }'; }
OUT=$(dev -4)
OUT6=$(dev -6 2>/dev/null || true)
HAVE6=$(command -v ip6tables >/dev/null && [ -d /proc/sys/net/ipv6 ] && echo 1 || true)

# --remove: takes it all away again.
if [ "${1:-}" = --remove ]; then
  for c in FORWARD:INF-ETH0-FWD INPUT:INF-ETH0-IN; do
    iptables -D "${c%%:*}" -j "${c##*:}" 2>/dev/null || true
    iptables -F "${c##*:}" 2>/dev/null || true
    iptables -X "${c##*:}" 2>/dev/null || true
  done
  if [ -n "$HAVE6" ]; then
    for c in FORWARD:INF-ETH0-FWD6 INPUT:INF-ETH0-IN6; do
      ip6tables -D "${c%%:*}" -j "${c##*:}" 2>/dev/null || true
      ip6tables -F "${c##*:}" 2>/dev/null || true
      ip6tables -X "${c##*:}" 2>/dev/null || true
    done
    ip6tables -t mangle -D PREROUTING -j INF-ETH0-PRE6 2>/dev/null || true
    ip6tables -t mangle -F INF-ETH0-PRE6 2>/dev/null || true
    ip6tables -t mangle -X INF-ETH0-PRE6 2>/dev/null || true
  fi
  iptables -t nat -D PREROUTING -m addrtype --dst-type LOCAL ! -i $TAP -j INF-ETH0-DNAT 2>/dev/null || true
  iptables -t nat -F INF-ETH0-DNAT 2>/dev/null || true
  iptables -t nat -X INF-ETH0-DNAT 2>/dev/null || true
  iptables -t mangle -D PREROUTING -j INF-ETH0-PRE 2>/dev/null || true
  iptables -t mangle -F INF-ETH0-PRE 2>/dev/null || true
  iptables -t mangle -X INF-ETH0-PRE 2>/dev/null || true
  for n in $NET $OLD_NET; do
    iptables -t nat -D POSTROUTING -s $n -o "$OUT" -j MASQUERADE 2>/dev/null || true
  done
  exit 0
fi

# chain NAME HOOK [TABLE]: a chain of ours, empty, that HOOK jumps to
# first (IPT: iptables or ip6tables).
IPT=iptables
chain() {
  $IPT ${3:+-t $3} -N "$1" 2>/dev/null || $IPT ${3:+-t $3} -F "$1"
  $IPT ${3:+-t $3} -C "$2" -j "$1" 2>/dev/null || $IPT ${3:+-t $3} -I "$2" 1 -j "$1"
}

# First, before any NAT (a DNAT of Docker's, say, to a published port):
# nothing of this machine's is reached from the tap, whichever address it
# has (public, loopback, a bridge's), but pings of 10.64.255.1 and what
# answers the server's own connections; no private, broadcast or
# multicast destinations either.
chain INF-ETH0-PRE PREROUTING mangle
iptables -t mangle -A INF-ETH0-PRE ! -i $TAP -j RETURN
iptables -t mangle -A INF-ETH0-PRE -d $HOST -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
iptables -t mangle -A INF-ETH0-PRE -d $HOST -p icmp --icmp-type echo-request -j RETURN
iptables -t mangle -A INF-ETH0-PRE -m addrtype --dst-type LOCAL -j DROP
iptables -t mangle -A INF-ETH0-PRE -m addrtype --dst-type BROADCAST -j DROP
iptables -t mangle -A INF-ETH0-PRE -m addrtype --dst-type MULTICAST -j DROP
for d in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 \
         172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3 240.0.0.0/4; do
  iptables -t mangle -A INF-ETH0-PRE -d $d -j DROP
done

chain INF-ETH0-FWD FORWARD
iptables -A INF-ETH0-FWD -o $TAP -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
iptables -A INF-ETH0-FWD -o $TAP -m conntrack --ctstate DNAT -j ACCEPT
iptables -A INF-ETH0-FWD -o $TAP -j DROP
for d in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 \
         172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3; do
  iptables -A INF-ETH0-FWD -i $TAP -d $d -j DROP
done
iptables -A INF-ETH0-FWD -i $TAP -p tcp --dport 25 -j REJECT --reject-with tcp-reset
iptables -A INF-ETH0-FWD -i $TAP -p tcp --syn -m connlimit --connlimit-above 4096 --connlimit-mask 32 -j REJECT
iptables -A INF-ETH0-FWD -i $TAP -o "$OUT" -j ACCEPT
iptables -A INF-ETH0-FWD -i $TAP -j DROP

# The server itself: its address there answers pings, and that's all
# (the devices' consoles are theirs, in the rack).
chain INF-ETH0-IN INPUT
iptables -A INF-ETH0-IN -i $TAP -p icmp --icmp-type echo-request -d $HOST -j ACCEPT
iptables -A INF-ETH0-IN -i $TAP -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
iptables -A INF-ETH0-IN -i $TAP -j DROP

iptables -t nat -D POSTROUTING -s $OLD_NET -o "$OUT" -j MASQUERADE 2>/dev/null || true
iptables -t nat -C POSTROUTING -s $NET -o "$OUT" -j MASQUERADE 2>/dev/null ||
  iptables -t nat -A POSTROUTING -s $NET -o "$OUT" -j MASQUERADE

# Ports forwarded to callers: the daemon fills the chain (its rules are
# DNATs of the server's own addresses' ports, from anywhere but the tap);
# it's only made here, and left as it is when it's there.
iptables -t nat -N INF-ETH0-DNAT 2>/dev/null || true
iptables -t nat -C PREROUTING -m addrtype --dst-type LOCAL ! -i $TAP -j INF-ETH0-DNAT 2>/dev/null ||
  iptables -t nat -I PREROUTING 1 -m addrtype --dst-type LOCAL ! -i $TAP -j INF-ETH0-DNAT

# IPv6: the rack's NAT64 prefix and the addresses of callers who are there
# are routed to the router on the tap (fd64:ffff::2). What comes out of it
# comes from those (nobody else's address is let out), and goes out of the
# IPv6 default route's interface, to the Internet's addresses alone (not
# private ones, nor those with IPv4's in them, 6to4's and Teredo's); no
# mail, and as many connections being opened as over IPv4. Nothing of the
# server's is reached but neighbour discovery and pings of its address
# there.
if [ -n "$HAVE6" ] && [ -n "$OUT6" ]; then
  IPT=ip6tables
  chain INF-ETH0-PRE6 PREROUTING mangle
  ip6tables -t mangle -A INF-ETH0-PRE6 ! -i $TAP -j RETURN
  ip6tables -t mangle -A INF-ETH0-PRE6 -s fe80::/10 -j RETURN
  ip6tables -t mangle -A INF-ETH0-PRE6 -s ::/128 -j RETURN
  ip6tables -t mangle -A INF-ETH0-PRE6 -m rpfilter --invert -j DROP
  chain INF-ETH0-FWD6 FORWARD
  for d in 2002::/16 2001::/32 2001:db8::/32; do
    ip6tables -A INF-ETH0-FWD6 -i $TAP -d $d -j DROP
  done
  ip6tables -A INF-ETH0-FWD6 -i $TAP ! -d 2000::/3 -j DROP
  ip6tables -A INF-ETH0-FWD6 -i $TAP -p tcp --dport 25 -j REJECT --reject-with tcp-reset
  ip6tables -A INF-ETH0-FWD6 -i $TAP -p tcp --syn -m connlimit --connlimit-above 4096 --connlimit-mask 64 -j REJECT
  ip6tables -A INF-ETH0-FWD6 -i $TAP -o "$OUT6" -j ACCEPT
  ip6tables -A INF-ETH0-FWD6 -i $TAP -j DROP
  ip6tables -A INF-ETH0-FWD6 -o $TAP -p tcp --dport 25 -j REJECT --reject-with tcp-reset
  ip6tables -A INF-ETH0-FWD6 -o $TAP -i "$OUT6" -j ACCEPT
  ip6tables -A INF-ETH0-FWD6 -o $TAP -j DROP
  chain INF-ETH0-IN6 INPUT
  for t in neighbour-solicitation neighbour-advertisement; do
    ip6tables -A INF-ETH0-IN6 -i $TAP -p ipv6-icmp --icmpv6-type $t -j ACCEPT
  done
  ip6tables -A INF-ETH0-IN6 -i $TAP -p ipv6-icmp --icmpv6-type echo-request -d $HOST6 -j ACCEPT
  ip6tables -A INF-ETH0-IN6 -i $TAP -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  ip6tables -A INF-ETH0-IN6 -i $TAP -j DROP
  [ "$(cat /proc/sys/net/ipv6/conf/all/forwarding)" = 1 ] || echo "firewall.sh: net.ipv6.conf.all.forwarding is off" >&2
fi
[ "$(cat /proc/sys/net/ipv4/ip_forward)" = 1 ] || echo "firewall.sh: net.ipv4.ip_forward is off" >&2
