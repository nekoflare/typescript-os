# inf-eth0

The telephone company the web version of TypeScriptOS dials (Dial-Up
Networking, `kernel/src/net/dialup.ts`), and the ISP behind it, a rack of
hardware (DESIGN.md, The ISP). A caller opens a WebSocket, behind nginx
at `/inf-eth0`, and sends a user name and password and then its Ethernet
frames; the call goes down a T1 of the rack's demarc to what's plugged
into it. Where that's an access server, one of its modems answers and
trains with the caller's, and the call goes at the rate they settle at;
where nothing answers, the caller gets NO CARRIER. Beyond the rack is
the uplink, the server's tap, whose traffic is NATed to the Internet
(and, where it's let in, from it: forwarded IPv4 ports, and IPv6 by the
rack's NAT64).

Install it (as root, on a Linux server with `/dev/net/tun`, iptables and
Python 3):

    mkdir -p /opt/inf-eth0
    cp inf-eth0d.py migrate.py ios.py devices.py isp.py lines.py boot.py view.py tcp.py modem.py nat64.py ip6.py rack.py net.py firewall.sh /opt/inf-eth0/
    cp inf-eth0.service /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now inf-eth0

copy `site/` there too (`/opt/inf-eth0/site`; `make deploy-inf-eth0`
at the top level does all of it), and put `nginx.conf`'s locations in
the site's HTTPS server block (and the
zones it names, in the http block: they limit how often each address
calls), and give yourself an account that builds the rack (privilege
15):

    /opt/inf-eth0/inf-eth0d.py passwd NAME 15
    systemctl reload inf-eth0

`make deploy-inf-eth0` (at the top level) copies it to `DEPLOY_HOST` and
restarts it. Its log is the service's: `journalctl -u inf-eth0`.

## The rack

What's in the rack, where, and how it's cabled and powered is
`/etc/inf-eth0/rack.json` (`INF_ETH0_RACK` instead), which `inf-eth0d.py
rack ...` changes (then `systemctl reload inf-eth0`):

    inf-eth0d.py rack add c2950-24 A 30
    inf-eth0d.py rack connect power pdu1:outlet4 sw2:power
    inf-eth0d.py rack connect crossover sw1:fa0/24 sw2:fa0/24
    inf-eth0d.py rack show

`rack catalogue` lists the models and cables. The site's `rack.html`
draws the rack, live, for everyone: each rack's front and back, the
devices as they look, the cables, and the lights as they are (links,
traffic, ports the spanning tree blocks, the access server's modems), with
no caller's name or address. Who has an account of inf-eth0's with
privilege 15 logs on there and builds it: racks devices from the
catalogue, drags them to move them, runs cables between ports, plugs and
unplugs them and switches devices on and off. What they ask for is
`rack ...`'s commands, which the daemon checks, does, saves and shows
every page at once (`view.py`, by the WebSocket nginx passes at
`/inf-eth0/rack`); `rack new-rack NAME` and `rack remove-rack NAME` add
and take away racks. A link comes up where a
cable of the right kind joins ports that agree; a device boots when it's
powered, and its running configuration is then its startup one,
`/etc/inf-eth0/devices/ID`. Each is configured as the real one is, from
its console: `telnet` to one of its addresses while dialed in (as1's
10.64.0.1 is the callers' gateway), or on its console port: `connect
ID` from inf-eth0's own console, `telnet 127.0.0.1 2323` on the server,
is a terminal plugged into it at the rack (Ctrl+^ x leaves it). A
console port is a serial line: it shows the device booting, and its
exec is the device's, logged in until its exec-timeout whoever comes
and goes. `write memory` keeps what's typed there.

The first start of a server that was the access server itself builds
the rack from its configuration (`migrate.py`; the old one is kept as
`startup-config.legacy`):

    pdu1  8-outlet PDU, powering the rest
    as1   AS5300 on the demarc's T1 1: the old configuration's users,
          limits, DHCP pool, Dialer0 (10.64.0.1/24, the callers'), banner;
          its 96 modems' lines answer (line 1 96, modem InOut)
    sw1   Catalyst 2950, joining as1 and r1 (10.64.1.3)
    r1    2621: NAT of 10.64.0.0/16 out of the uplink (10.64.255.2), the
          old configuration's forwards and NAT64 prefix
    ts1   2511 terminal server (10.64.1.4): its lines 1 to 3 are as1's,
          sw1's and r1's consoles, by rollover cables, reached by Telnet
          to 2001 to 2003 or by name from its exec

Switches have VLANs, access and trunk ports (802.1Q, with DTP), and a
spanning tree for each VLAN; routers route between VLANs on 802.1Q
subinterfaces (`manual.html`, The switch and VLANs). A terminal server's
lines are serial ports, which rollover cables join to consoles: Telnet
to its address at 2000 plus a line's number is put through to it
(reverse Telnet), and so is a host's name (`ip host`) at its prompt.

Their network is 10.64.1.0/24 (r1 .1, as1 .2, sw1 .3, ts1 .4), the uplink's
10.64.255.0/24 and fd64:ffff::/64, where the server is .1 and ::1. Who had
privilege 15 has it on every device (their console ports ask, `login
local`), and in inf-eth0's own configuration.

## inf-eth0's own configuration

`/etc/inf-eth0/startup-config` (`INF_ETH0_CONFIG` instead) has who builds
the rack (privilege 15; the command line's `passwd NAME [LEVEL]`, `remove
NAME` and `list` change it) and the IPv6 prefixes routed into the uplink:
a /96 the routers there translate (NAT64), and the /64 callers' own
addresses are in:

    inf-eth0(config)#ipv6 route 2a00:ccc1:102:31c::/96 Uplink
    inf-eth0(config)#ipv6 route 2a00:ccc1:102:31c::/64 Uplink

The server routes the /96 to fd64:ffff::2 (r1), and of the /64 the address
of each caller while the call lasts, so it may be the /64 the server is in
itself. They have to be the server's: routed to it, or on its link; the
server answers neighbour solicitations for callers' own addresses, and in
the /96 for those of callers who let anything in (`username NAME ipv6
inbound`, as1's), and solicits the router from each of them every 30
seconds, as some providers' routers learn a neighbour only from that.
The server has to forward IPv6, and where its own IPv6 address comes from
router advertisements, to keep taking them while it forwards:

    echo 'net.ipv6.conf.all.forwarding = 1' > /etc/sysctl.d/90-inf-eth0.conf
    echo 'net.ipv6.conf.eth0.accept_ra = 2' >> /etc/sysctl.d/90-inf-eth0.conf
    sysctl --system

(`eth0`: the interface IPv6's default route is on.)

## Callers

A call rings on a B channel of the AS5300's PRI, and one of its modems
(MICA's: 96, in slots 1 and 2, each on an async line, tty 1 to 96)
answers, if its line says so (`modem InOut` or `modem Dialin`). It trains
with the caller's as real ones do: V.8, line probing, the equalizers, the
final training and V.42, about 12 seconds for V.90, at a rate the call's
telephone line allows (`modem.py`: its noise, and whether it has the
digital path V.90 needs; 44000 to 52000 is usual, V.34's 28800 to 33600
where it hasn't). Each way goes no faster than that, with a modem's delay;
`show modem` and `show modem summary` tell. Then the caller logs in. An
account with `full-speed` (`username NAME full-speed`) is let off that once
it has: its calls go at 100 Mbit/s each way, or its own `bandwidth`, with
no modem's delay. Its quota still holds.

The access server's own users dial in, with its limits: Dialer0's
bandwidth (each call's, each way), calls in all and per user, and each
account's own (bandwidth, a quota each day, week or month, sessions, an
address of its own); as1's `show caller` and `show quota` tell. Use is
kept in `/etc/inf-eth0/usage.json`. The consoles, for whoever runs the
server, are `manual.html`.

A router's static translations on its interface to the uplink are
forwarded from the server's IPv4 address, port for port, but those the
server listens on itself and 25:

    r1(config)#ip nat inside source static tcp 10.64.0.5 80 interface FastEthernet0/1 8080

Callers' own IPv6 addresses are made in Dialer0's /64 (`manual.html`,
Addresses, ports and IPv6, has the whole configuration): as1 advertises it
to each call, whose address in it is its MAC's, the one it was given and
no other's. They aren't translated. as1 remembers what each caller has
started, and lets in only what answers that, or anything if the account
has `ipv6 inbound`.

`firewall.sh` keeps the uplink from the server (but its pings), from
private networks and from sending mail (25 isn't forwarded, or let in
over IPv6, either); callers don't reach each other (as1 doesn't hairpin,
but over IPv6 to an account that lets anything in, mail aside),
unless their accounts put them on one VLAN (`username NAME vlan 10`):
as1 bridges their calls onto it by its subinterface of it, and gives
them addresses from the pool that subinterface's address is in. Those
on a VLAN are one segment, with what the switches put on it.

## Code

`rack.py` is the physical model, `net.py` what frames do on it,
`devices.py` each device's configuration and console (on `ios.py`), and
`isp.py` what the devices do with them: calls, DHCP, routing, NAT, NAT64
(`nat64.py`), IPv6 (`ip6.py`), Telnet to their consoles (on `tcp.py`);
`modem.py` is how modems train and the pace calls go at, `lines.py` the
console ports' serial lines and `boot.py` what they show as devices boot;
`view.py` is the rack page's side (`site/rack.html`, `rack.css` and
`rack.js` the page's). The tests are `python3 -m unittest test_rack test_net test_devices test_isp
test_modem test_vlan test_ts test_view test_ip6`.
