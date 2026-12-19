# The network road, complete

How an HTTP request from a browser on the Internet reaches `httpd` in
TypeScriptOS's web version over Dial-Up Networking
(`kernel/src/net/dialup.ts`, the access server `server/inf-eth0/`), and
how the answer gets back. `SIMPLIFIED-NET-ROAD.md` has it in two lines.

The visitor reaches the system over IPv6, through NAT64. That's why
`httpd` logs them as addresses of `100.64.0.0/10`: those stand for IPv6
hosts. Below, `<P>::/96` is the server's NAT64 prefix, and the caller
(TypeScriptOS) has 10.64.0.2.

## Part 0: Setup, before any request

### The system in the tab

1. The site serves the Vite build with `Cross-Origin-Opener-Policy:
   same-origin` and `Cross-Origin-Embedder-Policy: require-corp`, so the
   page is cross-origin isolated and can use `SharedArrayBuffer`.
2. `platform/web/page.ts` starts agent 0 (`src/main.ts`) in a Web Worker.
   Agent 0 has the network stack, the desktop and the Terminal: `httpd`,
   TCP, IP and the Dial-Up Adapter all run in that one worker.
3. `main.ts` runs `startNet()` (Ethernet, ARP, IPv4, ICMP, UDP) and
   `startTcp()`, which registers TCP as IP protocol 6
   (`ipProtocol(6, { input: tcpInput, ... })`).
4. The filesystem agent is another worker. On the web its root is a
   tmpfs; agent 0 reaches it by messages.

### Dialing

5. Connect: `dial()` (`dialup.ts`) makes
   `new WebSocket("wss://tsos.catfla.re/inf-eth0")` inside agent 0's
   worker, with `binaryType = "arraybuffer"`.
6. TLS to the server. nginx's `location = /inf-eth0` proxies the upgrade
   to `127.0.0.1:8601`, sets `X-Forwarded-For`, and doesn't buffer.
7. `Server.serve()` in `inf-eth0d.py` (asyncio) reads the HTTP head,
   computes `Sec-WebSocket-Accept` (SHA-1 of the key and RFC 6455's GUID)
   and answers `101 Switching Protocols`.
8. The browser fires `onopen`. `dialup.ts` doesn't act inside the
   callback: it puts `{opened}` in its `inbox` and
   `tell(agentId(), "dialup.inbox")`s, a message from agent 0 to itself,
   through the SharedArrayBuffer mailbox (`platform/web/shared.ts`: an
   `Atomics` lock, the message queued, the agent's BELL incremented,
   `Atomics.notify`). The event loop runs `handle("dialup.inbox")` in its
   next turn.
9. After at least 1.2 s of make-believe dialing (`DIALING`), it sends
   `{"user", "password"}` as a text message.
10. The server checks the password (`check_password`, SHA-crypt, in a
    thread pool; 2 s more when it's wrong), then shutdown, the quota,
    calls per user and free lines. `address_for(user)` picks the address:
    the account's own if it has one and it's free, else a free one of
    10.64.0.2 to .254. It makes a MAC (`02:` and 5 random bytes), a
    `Caller` with two token buckets (`up`, `down`) for the bandwidth, and
    answers `{"ok": true, "mac": "02:...", "banner": "..."}`.
11. `answered()` checks the MAC and calls
    `addNic(root, { mac, transmit: (f) => ws.send(f) })`: the Dial-Up
    Adapter, its link up at "56,000 bps".
12. The stack gives the NIC an `Iface`, and DHCP (`net/dhcp.ts`) sends a
    DISCOVER: a frame, through `ws.send`, nginx, `Caller.from_caller` and
    `check()`, which sees UDP to port 67 and hands it to `Caller.dhcp()`.
    The daemon answers DHCP itself, with the address it chose, the gateway
    10.64.0.1 and DNS servers. The OFFER and ACK come back the same way;
    `watchIfaces`' `configured` makes the dialog say Connected, with the
    address.
13. NAT64: the configuration has `nat64 prefix stateful <P>::/96` and the
    account `ipv6 inbound`, so 10.64.0.2 is also `<P>::a40:2` (RFC 6052:
    the prefix and the 4 bytes `0a 40 00 02`). The daemon routes the /96
    to the TUN device `inf-eth0-64` (`route6`). Where the /96 is on the
    server's link, it answers neighbour solicitations for callers'
    addresses (`proxy6`) and solicits the upstream router from each of
    them every 30 s.
14. `httpd` in the Terminal: `httpdCommand` makes
    `new TcpServer(8000, 0, 16)`, which is `tcpListen(8000)`, and waits on
    `server.accept()`.

## Part 1: The request, from the browser to httpd

### The Internet

15. The browser opens `http://[<P>::a40:2]:8000/Desktop/` (or a name whose
    AAAA record is that). IPv6 isn't port-translated: it's port 8000
    itself.
16. The TCP SYN crosses the Internet as IPv6 and reaches the server's
    upstream router, which hands it to the server (a routed /96, or
    neighbour discovery, step 13).
17. The server's Linux: `ip6tables` `FORWARD` jumps to `INF-ETH0-FWD6`,
    which accepts what comes from `$OUT6` for `inf-eth0-64` (but TCP port
    25, which is reset). The route puts it into the TUN.

### The translator (`nat64.py`)

18. The TUN is readable: `from_tun()`, `os.read`, `Nat64.from_net(packet)`.
19. It checks that it's IPv6, its length, and that the destination's first
    12 bytes are the prefix. The last 4 (`0a400002`) find the `Caller` in
    `by_ip`. `inbound6(user)` has to be true, or it's `refused`.
20. The source is mapped (`Mappings.v4_of`): the browser's IPv6 address
    gets the next free address of `100.64.0.0/10`, such as 100.64.0.2, in
    the caller's own table (1024 entries at most, forgotten after 7440 s
    of quiet). Each IPv6 host gets one of its own.
21. `to4` (RFC 7915): a 20-byte IPv4 header, from 100.64.0.2 to 10.64.0.2,
    the hop limit as TTL, the traffic class as TOS. `transport()` changes
    the TCP checksum from IPv6's pseudo-header to IPv4's, and clamps a
    SYN's MSS to 1440, so that the answer fits 1500 bytes of IPv6.
22. `server.to_caller(c, packet)` puts an Ethernet header on it: to the
    caller's MAC, from the tap's, type 0x0800.
23. `Caller.send_frame`: the `down` bucket has to have room (otherwise it's
    dropped: that's the bandwidth limit), then `ws_send(writer, 2, frame)`,
    a binary WebSocket message (unmasked, from the server). The quota
    counts it.

### Back in the tab

24. asyncio writes it to nginx's connection on `127.0.0.1:8601`; nginx
    passes it on down the TLS connection.
25. In agent 0's worker, `ws.onmessage` gets an `ArrayBuffer`:
    `post({ frame: new Uint8Array(...) })`. The inbox holds 1024 at most
    (more are `droppedByCard`). If it was empty, it `tell`s itself
    `"dialup.inbox"` again.
26. On the web an agent's event loop doesn't block: it has returned to let
    the browser have its turn, and waits on its BELL with
    `Atomics.waitAsync`. The BELL rings, the loop runs a turn, and
    `handle("dialup.inbox")` drains the inbox: `c.nic.received(frame)` for
    each frame.
27. `Nic.received` counts it and calls `onFrame`, the stack's
    `input(iface, frame)`: Ethernet to our MAC or broadcast, type 0x0800,
    so `ipInput`.
28. `ipInput`: version 4, IHL at least 20, the total length fits, the
    header checksum is right, it's not a fragment (those are dropped:
    there's no reassembly), it's for our address, and its source is one
    that can send. Protocol 6: `protocols.get(6).input`.
29. `tcpInput`: the TCP checksum, with IPv4's pseudo-header (what nat64
    fixed); the segment and its MSS option. There's no connection for
    (100.64.0.2, its port, 8000), it's a SYN, and 8000 has a listener: if
    the backlog is full the SYN is ignored, and the peer tries again;
    otherwise `new TcpConnection`, `answer()`, `SYN-RECEIVED`, and a
    SYN-ACK goes out (as Part 2 sends things).
30. The browser's ACK comes the same way (steps 15 to 28). In
    `SYN-RECEIVED`, an acceptable ACK makes it `ESTABLISHED`, and
    `listener.accept(conn)`: `TcpServer` wraps it in a `TcpSocket`, queues
    it, and wakes `accept()`.
31. `httpd` goes on: `s = await server.accept()`,
    `from = formatIp(s.remoteAddress)`, which is "100.64.0.2": the log has
    the stand-in, not the browser's IPv6 address. 16 connections at most
    (more are answered 503). Then `serve()`.
32. The browser sends `GET /Desktop/ HTTP/1.1\r\nHost: ...\r\n\r\n` in one
    or more segments, the same way. `TcpConnection.input` puts in-order
    data in the receive buffer and acknowledges it at once; its `wake`
    settles the socket's `Signal`, and `readHead`'s `s.read()` resolves.
33. `readHead` reads Latin-1 until `\r\n\r\n`: 8 KiB at most, within 10 s,
    else a timeout, logged `"-" 408`. A browser's speculative preconnects,
    connections that never send a request, end that way.

### httpd works out the answer

34. Three words, the last `HTTP/`, `GET`. `decodeURIComponent`, no NUL, and
    `join(root, join("/", wanted).slice(1))`, so that `..` stops at the
    directory.
35. `files.stat(path)`: `sessionFiles()` asks the filesystem agent (another
    worker, through the same mailboxes, with `ask`), as who's logged on.
    `/Desktop` is a directory and ends in `/` (no 301), and has an
    `index.html`, which is what's served.

## Part 2: The response, from httpd to the browser

36. `respond()`: `HTTP/1.1 200 OK`, `Server: TSOS-httpd/1.0`, `Date`,
    `Connection: close`, `Content-Type: text/html; charset=utf-8`,
    `Content-Length`; `await s.write(head)`.
37. The body, 64 KiB at a time: `files.read(path, pos, n)` (the filesystem
    agent again), then `s.write(data)`.
38. The Terminal gets the log line:
    `100.64.0.2 - - [19/Dec/2026 19:35:31] "GET /Desktop/ HTTP/1.1" 200 -`.
39. `TcpConnection.write` buffers it. It's sent in segments of the MSS (at
    most 1440, with the clamp) as the peer's window and the congestion
    window allow (slow start, Reno), with the retransmission timer
    (RFC 6298) running.
40. Each segment is `ipSend(100.64.0.2, 6, segment)`:
    - `route()`: 100.64.0.2 isn't in 10.64.0.0/24, so it goes to the
      gateway, 10.64.0.1, on the Dial-Up Adapter's interface.
    - `resolveMac(10.64.0.1)`: from the ARP cache. The first time, a
      request is broadcast: through `ws.send` and the daemon's `check()`
      (ARP about the caller's own MAC and address) to the tap, where the
      server's Linux answers; `from_tap` gives the reply to this caller
      alone.
    - The IPv4 header (a random ID, TTL 64, its checksum) and Ethernet's
      (to the tap's MAC). The adapter has no offloads: `finishChecksum`
      works out the TCP checksum.
41. `Nic.send` pads the frame to 60 bytes, checks the MTU and the link, and
    calls `ops.transmit(frame)`: `ws.send(frame)`, a binary WebSocket
    message, masked (from the client).
42. TLS, nginx, `127.0.0.1:8601`, the daemon's `serve()` loop. `ws_read`
    reads the 2-byte header, the length, the 4-byte mask, and the data,
    which it unmasks (one big-integer XOR); messages are 64 KiB at most.
    Opcode 2: `caller.from_caller(frame)`.
43. `check(frame)`, against spoofing:
    - 14 to 1514 bytes, and room in the `up` bucket.
    - The source MAC is the caller's.
    - IPv4, not DHCP: the source address is the caller's, 10.64.0.2.
    - To an address of `100.64.0.0/10` (`frame[30] == 100 and
      frame[31] & 0xC0 == 64`): an IPv6 host's. It goes to
      `nat64.from_caller(self, frame[14:])`, not to the tap or iptables.
44. `Nat64.from_caller`: the IPv4 header is checked (version, IHL, length,
    checksum); no fragments. `v6_of(100.64.0.2)` gives the browser's IPv6
    address (no mapping: `unmapped`, dropped). What wouldn't fit 1500
    bytes of IPv6 with DF set is answered with ICMP's Fragmentation Needed
    (`frag_needed`), as a router would.
45. `to6`: an IPv6 header from `<P>::a40:2` to the browser, the TTL as the
    hop limit, the TCP checksum changed for IPv6's pseudo-header.
    `to_tun`: `os.write(tun, packet)`.
46. The server's Linux routes it from `inf-eth0-64` out of `$OUT6`;
    `INF-ETH0-FWD6` lets what comes from the TUN out. Onto the Internet.
47. The browser gets IPv6 TCP segments from `[<P>::a40:2]:8000` and
    acknowledges them; each ACK goes the whole of Part 1's way to
    TypeScriptOS's TCP, which frees its send buffer and grows its
    congestion window. The page is shown.

### Closing

48. `serve()` resolves; `await s.flush()` (until all of it is
    acknowledged), then `s.close()`: a FIN. The browser's FIN comes, is
    acknowledged, and the connection is over. A connection is one request
    (`Connection: close`). `open.delete(s)`.
49. `/favicon.ico`, if the browser asks for it, goes the same way from
    step 15; `stat` fails, and it's a 404.
