# The network road, simplified

How an HTTP request from a browser on the Internet reaches `httpd` in
TypeScriptOS's web version over Dial-Up Networking, and how the answer
gets back. The whole road, step by step, is in `COMPLETE-NET-ROAD.md`.

## Request

```
Your browser -> Internet (IPv6) -> server's Linux -> TUN inf-eth0-64 -> nat64.py (IPv6 → IPv4) -> inf-eth0d.py -> WebSocket -> nginx -> TLS -> TypeScriptOS tab (agent 0's Web Worker) -> dialup.ts -> Dial-Up Adapter -> Ethernet -> IPv4 -> TCP -> httpd -> filesystem agent
```

## Response

```
filesystem agent -> httpd -> TCP -> IPv4 -> Ethernet -> Dial-Up Adapter -> WebSocket -> TLS -> nginx -> inf-eth0d.py -> nat64.py (IPv4 → IPv6) -> TUN inf-eth0-64 -> server's Linux -> Internet (IPv6) -> Your browser
```
