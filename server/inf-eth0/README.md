# inf-eth0

The access server the web version of TypeScriptOS dials (Dial-Up
Networking, `kernel/src/net/dialup.ts`): a WebSocket, behind nginx at
`/inf-eth0`, that takes a user name and password and then the caller's
Ethernet frames, onto a tap device whose traffic is NATed to the Internet.

Install it (as root, on a Linux server with `/dev/net/tun`, iptables and
Python 3):

    mkdir -p /opt/inf-eth0
    cp inf-eth0d.py console.py firewall.sh /opt/inf-eth0/
    cp inf-eth0.service /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now inf-eth0

put `nginx.conf`'s location in the site's HTTPS server block, and give
yourself an account that administers it (privilege 15):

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

`make deploy-inf-eth0` (at the top level) copies it to `DEPLOY_HOST` and
restarts it. Its log is the service's: `journalctl -u inf-eth0`.

Callers get 10.64.0.2 to .254 by DHCP, the server's 10.64.0.1 as their
gateway and public DNS servers; each may move 10 Mbit/s each way unless
Dialer0's bandwidth says otherwise. `firewall.sh` keeps them from the
server (but its pings and the console), from private networks, from each
other and from sending mail.
