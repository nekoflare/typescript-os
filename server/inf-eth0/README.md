# inf-eth0

The access server the web version of TypeScriptOS dials (Dial-Up
Networking, `kernel/src/net/dialup.ts`): a WebSocket, behind nginx at
`/inf-eth0`, that takes a user name and password and then the caller's
Ethernet frames, onto a tap device whose traffic is NATed to the Internet
(and, where it's let in, from it: forwarded IPv4 ports, and IPv6 by NAT64).

Install it (as root, on a Linux server with `/dev/net/tun`, iptables and
Python 3):

    mkdir -p /opt/inf-eth0
    cp inf-eth0d.py console.py ios.py devices.py isp.py tcp.py nat64.py rack.py net.py firewall.sh /opt/inf-eth0/
    cp inf-eth0.service /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now inf-eth0

put `nginx.conf`'s location in the site's HTTPS server block (and the
zones it names, in the http block: they limit how often each address
calls), and give yourself an account that administers it (privilege 15):

    /opt/inf-eth0/inf-eth0d.py passwd NAME 15
    systemctl reload inf-eth0

The rest is done from its console, an old Cisco router's: `telnet
10.64.0.1` in TypeScriptOS's Terminal while dialed in, or `telnet
127.0.0.1 2323` on the server. Every account may dial in; privilege 15
also administers. What's typed there changes the running configuration,
and `write memory` keeps it in `/etc/inf-eth0/startup-config`, which is
read when the server starts (or is reloaded: SIGHUP):

    inf-eth0#configure terminal
    inf-eth0(config)#username friend secret hunter2
    inf-eth0(config)#no username bob
    inf-eth0(config)#interface Dialer0
    inf-eth0(config-if)#bandwidth 2000
    inf-eth0(config-if)#max-calls per-user 1
    inf-eth0(config-if)#end
    inf-eth0#show caller
    inf-eth0#clear line 1
    inf-eth0#write memory

An account may have limits of its own, which take the place of Dialer0's:

    inf-eth0(config)#username alice bandwidth 512 quota 2000 monthly max-sessions 1 secret hunter2
    inf-eth0(config)#no username alice quota

bandwidth is in Kbit/sec each way, quota in MB (10^6 bytes, both ways)
each day, week or month (UTC). A quota used up hangs the user up, and
they can't call again until the period's over. `show quota` lists
everyone's limits and use; `clear quota user NAME` starts it again. Use
is kept in `/etc/inf-eth0/usage.json`, so it lasts restarts.

The whole of it, for whoever runs the server, is `manual.html`.

`?` lists what can come next; commands are abbreviated as far as they're
unambiguous. `show running-config` has all there is to set: the host name,
an enable secret, accounts, the DHCP pool's DNS servers and lease, the
banner, Dialer0's bandwidth (each call's, each way), calls in all and per
user, shutdown (hangs everybody up and takes no calls), and the console's
exec-timeout. `show caller`, `show users`, `show interfaces`, `show ip
dhcp binding` and `show logging` tell what's going on; `clear line N`
and `clear caller user NAME` hang up. The command line has `passwd NAME
[LEVEL]`, `remove NAME` and `list`, for the startup configuration.

The ISP behind the server is to be a rack of hardware (DESIGN.md, The
ISP). Its model is `rack.py`, which the server doesn't use yet;
`inf-eth0d.py rack ...` builds one in `/etc/inf-eth0/rack.json`
(`INF_ETH0_RACK` instead) and shows what its cables make of it:

    inf-eth0d.py rack add pdu-8 A 1
    inf-eth0d.py rack add c2950-24 A 40
    inf-eth0d.py rack connect power pdu1:outlet1 sw1:power
    inf-eth0d.py rack connect crossover sw1:fa0/24 uplink:internet
    inf-eth0d.py rack show

`rack catalogue` lists the models and cables. What frames do on it is
`net.py`'s, each device's configuration and console `devices.py`'s, and
what the devices do with them (calls, routing, NAT, NAT64, Telnet to
their consoles, on `tcp.py`) `isp.py`'s; none of it is used by the
server yet either. Their tests are `python3 -m unittest test_rack
test_net test_devices test_isp`.

`make deploy-inf-eth0` (at the top level) copies it to `DEPLOY_HOST` and
restarts it. Its log is the service's: `journalctl -u inf-eth0`.

Ports and IPv6: an account may have an address of its own, ports of the
server's IPv4 address forwarded to it, and, once the server has a NAT64
prefix, what comes to its IPv6 address let in:

    inf-eth0(config)#nat64 prefix stateful 2a00:ccc1:102:31c::/96
    inf-eth0(config)#username alice ip address 10.64.0.5 ipv6 inbound
    inf-eth0(config)#ip nat inside source static tcp 10.64.0.5 80 interface Ethernet0 8080

Callers stay IPv4's alone: 10.64.0.5 is also 2a00:ccc1:102:31c::a40:5,
and what reaches that is translated (`nat64.py`) and given to the caller
from an address of 100.64.0.0/10 that stands for the IPv6 host. The /96
has to be the server's: routed to it, or on its link (the server answers
neighbour solicitations for callers' addresses then, and solicits the
router from each of them, every 30 seconds: some providers' routers learn
a neighbour only from that, as their own solicitations don't reach the
server, and anti-spoofing drops what it sends from its link-local
address). The server has to
forward IPv6, and where its own IPv6 address comes from router
advertisements, to keep taking them while it forwards:

    echo 'net.ipv6.conf.all.forwarding = 1' > /etc/sysctl.d/90-inf-eth0.conf
    echo 'net.ipv6.conf.eth0.accept_ra = 2' >> /etc/sysctl.d/90-inf-eth0.conf
    sysctl --system

(`eth0`: the interface IPv6's default route is on.)

Callers get 10.64.0.2 to .254 by DHCP, the server's 10.64.0.1 as their
gateway and public DNS servers; each may move 10 Mbit/s each way unless
Dialer0's bandwidth says otherwise. `firewall.sh` keeps them from the
server (but its pings and the console), from private networks, from each
other and from sending mail (25 isn't forwarded, or let in over IPv6,
either).
