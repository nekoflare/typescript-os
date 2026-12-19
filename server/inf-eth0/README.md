# inf-eth0

The access server the web version of TypeScriptOS dials (Dial-Up
Networking, `kernel/src/net/dialup.ts`): a WebSocket, behind nginx at
`/inf-eth0`, that takes a user name and password and then the caller's
Ethernet frames, onto a tap device whose traffic is NATed to the Internet.

Install it (as root, on a Linux server with `/dev/net/tun`, iptables and
Python 3):

    mkdir -p /opt/inf-eth0
    cp inf-eth0d.py firewall.sh /opt/inf-eth0/
    cp inf-eth0.service /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now inf-eth0

put `nginx.conf`'s location in the site's HTTPS server block, and give
somebody an account:

    /opt/inf-eth0/inf-eth0d.py passwd NAME
    /opt/inf-eth0/inf-eth0d.py remove NAME

`make deploy-inf-eth0` (at the top level) copies it to `DEPLOY_HOST` and
restarts it. Its log is the service's: `journalctl -u inf-eth0`.

Callers get 10.64.0.2 to .254 by DHCP, the server's 10.64.0.1 as their
gateway and public DNS servers; each may move 10 Mbit/s each way.
`firewall.sh` keeps them from the server, from private networks, from each
other and from sending mail.
