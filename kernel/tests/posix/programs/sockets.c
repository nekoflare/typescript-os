// Sockets: TCP and UDP on the loopback interface, by IPv4 and IPv6, and
// AF_UNIX ones.
#include "../sys.h"
#include "../../../../ports/abi/sys/ioccom.h"

typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
struct in { u16 family, port; u32 ip; u8 zero[8]; };

enum { UNIX = AF_UNIX, INET = AF_INET, STREAM = SOCK_STREAM, DGRAM = SOCK_DGRAM, NONBLOCK = O_NONBLOCK, OOB = MSG_OOB, PEEK = MSG_PEEK, TRUNC = MSG_TRUNC, DONTWAIT = MSG_DONTWAIT, WAITALL = MSG_WAITALL, NOSIGNAL = MSG_NOSIGNAL };
#define LOOPBACK 0x0100007f // 127.0.0.1 in network order

static char buf[300000];
static volatile int pipes;
static void on_pipe(int s) { pipes++; }

static i64 tcp(void) { return sys(socket, INET, STREAM, 0); }
static i64 udp(void) { return sys(socket, INET, DGRAM | SOCK_NONBLOCK, 0); }
static struct in at(u32 ip, u16 port) { return (struct in){INET, port, ip, {0}}; }
static i64 bind_to(i64 s, u32 ip, u16 port) {
  struct in a = at(ip, port);
  return sys(bind, s, &a, 16);
}
static i64 connect_to(i64 s, u16 port) {
  struct in a = at(LOOPBACK, port);
  return sys(connect, s, &a, 16);
}
static struct in name(i64 s) {
  struct in a = {0};
  u32 len = 16;
  sys(getsockname, s, &a, &len);
  return a;
}
static i64 send_(i64 s, const char *b, int flags) { return sys(sendto, s, b, length(b), flags, 0, 0); }
static i64 recv_(i64 s, u64 n, int flags) {
  i64 r = sys(recvfrom, s, buf, n, flags, 0, 0);
  if (r >= 0 && r < (i64)sizeof buf) buf[r] = 0;
  return r;
}
static void got(const char *what, i64 s, u64 n, int flags) {
  i64 r = recv_(s, n, flags);
  put(what);
  put(": ");
  dec(r);
  if (r > 0) put(" "), put(buf);
  put("\n");
}
static i64 option(i64 s, int level, int which) {
  int v = -1;
  u32 len = 4;
  i64 r = sys(getsockopt, s, level, which, &v, &len);
  return r < 0 ? r : v;
}
static i64 set(i64 s, int level, int which, int v) { return sys(setsockopt, s, level, which, &v, 4); }
static void polled(const char *what, i64 s) {
  struct pollfd p = {s, POLLIN | POLLPRI | POLLOUT, 0};
  sys(poll, &p, 1, 0, 0);
  showx(what, p.revents & 0xff);
}
static i64 available(i64 s) {
  int n = -1;
  i64 r = sys(ioctl, s, _IOR('f', 127, int), &n);
  return r < 0 ? r : n;
}
static void pause_ms(i64 ms) { sys(sleep, CLOCK_MONOTONIC, 0, ms * 1000000, 0); }
static i64 now(void) { return sys(clock_get, CLOCK_MONOTONIC) / 1000000; }

static void streams(void) {
  i64 l = tcp(), c = tcp(), s;
  polled("fresh", c);
  show("not connected", recv_(c, 1, 0));
  show("send unconnected", send_(c, "x", 0));
  show("pipe signals", pipes);
  show("bind", bind_to(l, LOOPBACK, 0));
  u16 port = name(l).port;
  show("has a port", port != 0);
  show("bind again", bind_to(l, LOOPBACK, 0));
  i64 other = tcp();
  show("in use", bind_to(other, LOOPBACK, port));
  show("not ours", bind_to(other, 0x04030201, 0));
  show("refused", connect_to(c, port));
  show("listen", sys(listen, l, 5));
  show("is listening", option(l, SOL_SOCKET, SO_ACCEPTCONN));
  polled("listening", l);
  show("accept none", sys(fcntl, l, F_SETFL, NONBLOCK) ?: sys(accept, l, 0, 0, 0));
  show("connect", connect_to(c, port));
  show("connect again", connect_to(c, port));
  polled("to accept", l);
  struct in from = {0};
  u32 len = 16;
  s = sys(accept, l, &from, &len, 0);
  show("accepted", s >= 0);
  show("from", len == 16 && from.family == INET && from.ip == LOOPBACK && from.port == name(c).port);
  len = 16;
  show("peer", sys(getpeername, c, &from, &len) == 0 && from.port == port);
  polled("connected", c);

  show("sent", send_(c, "hello, socket", 0));
  polled("readable", s);
  got("peeked", s, 5, PEEK);
  got("received", s, 7, 0);
  got("rest", s, 100, 0);
  got("nothing", s, 100, DONTWAIT);
  i64 time[2] = {0, 50000};
  sys(setsockopt, s, SOL_SOCKET, SO_RCVTIMEO, time, 16);
  i64 t0 = now();
  show("times out", recv_(s, 1, 0));
  show("after a while", now() - t0 >= 45);
  // A read of all of it waits for all of it.
  if (fork() == 0) {
    pause_ms(20);
    send_(c, "first ", 0);
    pause_ms(20);
    send_(c, "second", 0);
    sys(exit, 0);
  }
  time[1] = 0;
  sys(setsockopt, s, SOL_SOCKET, SO_RCVTIMEO, time, 16);
  got("all", s, 12, WAITALL);
  wait_for(-1);

  // More than fits: the writer waits for the reader.
  if (fork() == 0) {
    for (u64 i = 0; i < sizeof buf; i += 100) buf[i] = i / 100;
    for (int i = 0; i < 10; i++)
      if (sys(write, c, buf, sizeof buf) != sizeof buf) sys(exit, 1);
    sys(exit, 0);
  }
  u64 total = 0, wrong = 0;
  while (total < 10 * sizeof buf) {
    i64 n = sys(read, s, buf, 40000);
    if (n <= 0) break;
    u64 at = total % sizeof buf;
    for (u64 i = (at + 99) / 100 * 100; i < at + n; i += 100) wrong += (u8)buf[i - at] != (u8)(i % sizeof buf / 100);
    total += n;
  }
  wait_for(-1);
  show("long", total);
  show("wrong", wrong);
  show("writer", waited.si_status);
  // Until it's full.
  sys(fcntl, c, F_SETFL, NONBLOCK);
  i64 n;
  while ((n = sys(write, c, buf, sizeof buf)) > 0) total += n;
  show("full", n);
  polled("not writable", c);
  while (total > 10 * sizeof buf && (n = sys(read, s, buf, sizeof buf)) > 0) total -= n;
  show("emptied", total);
  polled("writable", c);
  sys(fcntl, c, F_SETFL, 0);

  // The urgent byte.
  send_(c, "abc", OOB);
  pause_ms(10);
  polled("urgent", s);
  got("before it", s, 10, 0);
  int mark = -1;
  mark = sys(sockatmark, s);
  show("at the mark", mark);
  got("urgent byte", s, 1, OOB);
  got("only once", s, 1, OOB);
  send_(c, "def", 0);
  got("after it", s, 10, 0);

  // One side ends, the other goes on.
  show("shutdown", sys(shutdown, c, 1));
  show("write after", send_(c, "x", NOSIGNAL));
  got("end", s, 1, 0);
  polled("ended", s);
  show("other way", send_(s, "still", 0));
  got("still there", c, 10, 0);
  sys(close, s);
  pause_ms(10);
  got("both ended", c, 10, 0);
  polled("over", c);
  sys(close, c);

  // Closed by the peer: the first write goes nowhere, the second says so.
  c = tcp();
  connect_to(c, port);
  s = sys(accept, l, 0, 0, 0);
  sys(close, s);
  pause_ms(10);
  show("into the void", send_(c, "x", 0));
  pause_ms(10);
  pipes = 0;
  show("broken pipe", send_(c, "x", 0));
  show("signal", pipes);
  sys(close, c);
  // Closed with something unread: a reset.
  c = tcp();
  connect_to(c, port);
  s = sys(accept, l, 0, 0, 0);
  send_(c, "unread", 0);
  send_(s, "answer", 0);
  pause_ms(10);
  sys(close, s);
  pause_ms(10);
  polled("reset", c);
  show("error", option(c, SOL_SOCKET, SO_ERROR));
  show("no more", option(c, SOL_SOCKET, SO_ERROR));
  got("its answer", c, 10, 0);
  sys(close, c);

  // Without waiting.
  c = sys(socket, INET, STREAM | SOCK_NONBLOCK, 0);
  i64 r = connect_to(c, port);
  show("in progress", r == -EINPROGRESS || r == 0);
  pause_ms(10);
  polled("is connected", c);
  show("no error", option(c, SOL_SOCKET, SO_ERROR));
  sys(close, c);
  sys(close, l);
  c = sys(socket, INET, STREAM | SOCK_NONBLOCK, 0);
  r = connect_to(c, port);
  pause_ms(10);
  show("refused later", r == -ECONNREFUSED ? -ECONNREFUSED : -option(c, SOL_SOCKET, SO_ERROR));
  sys(close, c);

  show("reuse", set(other, SOL_SOCKET, SO_REUSEADDR, 1) ?: option(other, SOL_SOCKET, SO_REUSEADDR));
  show("no delay", set(other, IPPROTO_TCP, TCP_NODELAY, 1) ?: option(other, IPPROTO_TCP, TCP_NODELAY));
  show("no such option", set(other, IPPROTO_TCP, 999, 1));
  show("type", option(other, SOL_SOCKET, SO_TYPE));
  show("domain", option(other, SOL_SOCKET, SO_DOMAIN));
  show("protocol", option(other, SOL_SOCKET, SO_PROTOCOL));
  show("shutdown unconnected", sys(shutdown, other, 2));
  show("accept unconnected", sys(accept, other, 0, 0, 0));
  show("not a socket", sys(listen, 1, 5));
  show("no such family", sys(socket, 99, STREAM, 0));
  show("no such protocol", sys(socket, INET, STREAM, 17));
  sys(close, other);
}

static void datagrams(void) {
  i64 a = udp(), b = udp(), c = udp();
  bind_to(a, LOOPBACK, 0);
  bind_to(b, LOOPBACK, 0);
  struct in an = name(a), bn = name(b), from = {0};
  u32 len = 16;
  show("no address", send_(a, "x", 0));
  polled("a datagram socket", a);
  show("to", sys(sendto, a, "one", 3, 0, &bn, 16));
  show("to", sys(sendto, a, "", 0, 0, &bn, 16));
  show("to", sys(sendto, a, "a longer one", 12, 0, &bn, 16));
  show("next", available(b));
  show("got", sys(recvfrom, b, buf, 100, 0, &from, &len));
  show("from", from.port == an.port && from.ip == LOOPBACK && len == 16);
  got("empty", b, 100, 0);
  struct iovec v = {buf, 4};
  struct msghdr m = {&from, 16, 1, &v, 0, 0, 0};
  show("cut", sys(recvmsg, b, &m, TRUNC));
  show("truncated", m.msg_flags == MSG_TRUNC);
  show("none", recv_(b, 100, 0));

  show("connect", sys(connect, b, &an, 16));
  show("wrong sender", sys(sendto, c, "wrong", 5, 0, &bn, 16));
  show("right sender", sys(sendto, a, "right", 5, 0, &bn, 16));
  got("only", b, 100, 0);
  got("only", b, 100, 0);
  show("connected", send_(b, "back", 0));
  got("came", a, 100, 0);
  sys(close, a);
  show("nobody there", send_(b, "x", 0));
  polled("an error", b);
  show("refused", send_(b, "x", 0));
  show("refused", recv_(b, 1, 0));
  struct in none = {0};
  show("disconnect", sys(connect, b, &none, 16));
  len = 16;
  show("no peer", sys(getpeername, b, &from, &len));
  i64 d = udp();
  a = udp();
  bind_to(a, LOOPBACK, 0);
  an = name(a);
  show("in use", bind_to(d, LOOPBACK, an.port));
  show("in use", bind_to(d, 0, an.port));
  set(a, SOL_SOCKET, SO_REUSEADDR, 1);
  set(d, SOL_SOCKET, SO_REUSEADDR, 1);
  show("reused", bind_to(d, 0, an.port));
  struct in all = at(0xffffffff, 1);
  show("broadcast", sys(connect, d, &all, 16));
  show("too long", sys(sendto, d, buf, 70000, 0, &bn, 16));
  show("listen", sys(listen, d, 1));
  show("shutdown", sys(shutdown, d, 2));
  sys(close, b);
  sys(close, c);
  sys(close, d);
}

static void unix_sockets(void) {
  int s[2], p[2];
  show("pair", sys(socketpair, UNIX, STREAM, 0, s));
  send_(s[0], "one two", 0);
  got("stream", s[1], 3, 0);
  got("stream", s[1], 30, 0);
  // A pipe's end, sent along.
  sys(pipe, p, 0);
  struct { struct cmsghdr h; int pad, fd, more; } ctl = {{20, SOL_SOCKET, SCM_RIGHTS}, 0, p[0], 0};
  char byte = '!';
  struct iovec v = {&byte, 1};
  struct msghdr m = {0, 0, 1, &v, &ctl, sizeof ctl, 0};
  show("sent", sys(sendmsg, s[0], &m, 0));
  sys(close, p[0]);
  sys(write, p[1], "through a sent pipe", 19);
  ctl.fd = -1;
  show("received", sys(recvmsg, s[1], &m, 0));
  i64 n = sys(read, ctl.fd, buf, 100);
  buf[n > 0 ? n : 0] = 0;
  put(buf);
  put("\n");
  send_(s[0], "unread", 0);
  sys(close, s[1]);
  polled("closed", s[0]);
  got("reset", s[0], 1, 0);
  got("end", s[0], 1, 0);
  show("broken pipe", send_(s[0], "x", NOSIGNAL));
  sys(socketpair, UNIX, DGRAM, 0, s);
  send_(s[0], "one", 0);
  send_(s[0], "two", 0);
  got("packet", s[1], 100, 0);
  got("cut", s[1], 2, 0);
  got("none", s[1], 2, DONTWAIT);
  struct { u16 family; char path[8]; } un = {UNIX, "/tmp/s"};
  i64 l = sys(socket, UNIX, STREAM, 0), c = sys(socket, UNIX, STREAM, 0);
  show("not there", sys(connect, c, &un, sizeof un));
  show("bind", sys(bind, l, &un, sizeof un));
  show("no listener", sys(connect, c, &un, sizeof un));
  sys(listen, l, 0);
  show("connect", sys(connect, c, &un, sizeof un));
  i64 x = sys(socket, UNIX, STREAM | SOCK_NONBLOCK, 0);
  show("no room", sys(connect, x, &un, sizeof un));
  i64 a = sys(accept, l, 0, 0, 0);
  show("room", sys(connect, x, &un, sizeof un));
  sys(shutdown, c, 1);
  got("end", a, 1, 0);
  sys(unlink, AT_FDCWD, "/tmp/s", 0);
}

// ------------------------------------------------------------ IPv6

struct in6 { u16 family, port; u32 flow; u8 ip[16]; u32 scope; };
enum { INET6 = AF_INET6 };
static const u8 ANY6[16], LOOPBACK6[16] = {[15] = 1}, GLOBAL[16] = {0x20, 1, 0xd, 0xb8, [15] = 1}, LINK[16] = {0xfe, 0x80, [15] = 1};
static const u8 MAPPED[16] = {[10] = 0xff, 0xff, 127, 0, 0, 1}, MAPPED_ANY[16] = {[10] = 0xff, 0xff};

static struct in6 at6(const u8 *ip, u16 port) {
  struct in6 a = {INET6, port};
  for (int i = 0; i < 16; i++) a.ip[i] = ip[i];
  return a;
}
static int is6(struct in6 a, const u8 *ip) {
  for (int i = 0; i < 16; i++)
    if (a.ip[i] != ip[i]) return 0;
  return a.family == INET6 && a.flow == 0 && a.scope == 0;
}
static i64 tcp6(void) { return sys(socket, INET6, STREAM, 0); }
static i64 udp6(void) { return sys(socket, INET6, DGRAM | SOCK_NONBLOCK, 0); }
static i64 bind6(i64 s, const u8 *ip, u16 port) {
  struct in6 a = at6(ip, port);
  return sys(bind, s, &a, sizeof a);
}
static i64 connect6(i64 s, const u8 *ip, u16 port) {
  struct in6 a = at6(ip, port);
  return sys(connect, s, &a, sizeof a);
}
static struct in6 name6(i64 s, int peer) {
  struct in6 a = {0};
  u32 len = 100;
  if (peer) sys(getpeername, s, &a, &len);
  else sys(getsockname, s, &a, &len);
  return len == 28 ? a : (struct in6){0};
}

// (Each of these is to be 1.)
static void six(void) {
  // One that listens to both.
  i64 l = tcp6(), c = tcp6(), s;
  show("domain", option(l, SOL_SOCKET, SO_DOMAIN) == INET6);
  show("no name", is6(name6(l, 0), ANY6) && name6(l, 0).port == 0);
  show("bind", bind6(l, ANY6, 0) == 0);
  u16 port = name6(l, 0).port;
  show("its name", is6(name6(l, 0), ANY6) && port != 0);
  sys(listen, l, 5);
  show("connect", connect6(c, LOOPBACK6, port) == 0);
  struct in6 from = {0};
  u32 len = sizeof from;
  s = sys(accept, l, &from, &len, 0);
  show("accept", s >= 0 && len == 28 && is6(from, LOOPBACK6) && from.port == name6(c, 0).port);
  show("names", is6(name6(c, 0), LOOPBACK6) && is6(name6(c, 1), LOOPBACK6) && is6(name6(s, 0), LOOPBACK6) && name6(c, 1).port == port);
  send_(c, "over IPv6", 0);
  got("got", s, 100, 0);
  sys(close, c);
  sys(close, s);
  c = tcp();
  show("by IPv4", connect_to(c, port) == 0);
  s = sys(accept, l, 0, 0, 0);
  show("mapped", is6(name6(s, 0), MAPPED) && is6(name6(s, 1), MAPPED) && name6(s, 1).port == name(c).port);
  show("its family", option(s, SOL_SOCKET, SO_DOMAIN) == INET6);
  send_(s, "over IPv4", 0);
  got("got", c, 100, 0);
  sys(close, c);
  sys(close, s);
  c = tcp6();
  show("by a mapped address", connect6(c, MAPPED, port) == 0 && is6(name6(c, 0), MAPPED));
  sys(close, c);
  c = tcp6();
  show("to ::", connect6(c, ANY6, port) == 0 && is6(name6(c, 1), LOOPBACK6));
  sys(close, c);
  c = tcp();
  show("IPv4's is taken", bind_to(c, 0, port) == -EADDRINUSE);
  sys(close, c);
  sys(close, l);
  c = tcp6();
  show("refused", connect6(c, LOOPBACK6, port) == -ECONNREFUSED);
  sys(close, c);

  // One for IPv6 alone.
  l = tcp6();
  show("both by default", option(l, IPPROTO_IPV6, IPV6_V6ONLY) == 0);
  show("IPv6 only", set(l, IPPROTO_IPV6, IPV6_V6ONLY, 1) == 0 && option(l, IPPROTO_IPV6, IPV6_V6ONLY) == 1);
  show("no mapped address", bind6(l, MAPPED_ANY, 0) == -EINVAL);
  bind6(l, ANY6, 0);
  port = name6(l, 0).port;
  show("too late", set(l, IPPROTO_IPV6, IPV6_V6ONLY, 0) == -EINVAL);
  sys(listen, l, 5);
  i64 other = tcp();
  show("IPv4's is free", bind_to(other, 0, port) == 0);
  c = tcp();
  show("IPv4 refused", connect_to(c, port) == -ECONNREFUSED);
  sys(listen, other, 5);
  show("each its own", connect_to(c, port) == 0);
  s = sys(accept, other, 0, 0, 0);
  show("to IPv4's", name(s).family == INET && name(s).ip == LOOPBACK);
  sys(close, s);
  sys(close, c);
  sys(close, other);
  sys(close, l);
  l = tcp6();
  bind6(l, MAPPED_ANY, 0);
  show("IPv4 alone", is6(name6(l, 0), MAPPED_ANY));
  port = name6(l, 0).port;
  sys(listen, l, 5);
  c = tcp6();
  show("not by IPv6", connect6(c, LOOPBACK6, port) == -ECONNREFUSED);
  show("by IPv4", connect6(c, MAPPED, port) == 0);
  sys(close, c);
  sys(close, l);

  // What can't be.
  c = tcp6();
  struct in v4 = at(LOOPBACK, 1);
  struct in6 v6 = at6(LOOPBACK6, 1);
  show("IPv4's address", sys(connect, c, &v4, 28) == -EAFNOSUPPORT && sys(bind, c, &v4, 28) == -EAFNOSUPPORT);
  show("a short one", sys(connect, c, &v6, 16) == -EINVAL && sys(bind, c, &v6, 27) == -EINVAL);
  show("not ours", bind6(c, GLOBAL, 0) == -EADDRNOTAVAIL);
  show("no way there", connect6(c, GLOBAL, 80) == -ENETUNREACH);
  show("of no interface", connect6(c, LINK, 80) == -EINVAL);
  v6 = at6(LINK, 80);
  v6.scope = 70000;
  show("of one there can't be", sys(connect, c, &v6, 28) == -ENXIO);
  show("hops", option(c, IPPROTO_IPV6, IPV6_UNICAST_HOPS) == 64 && set(c, IPPROTO_IPV6, IPV6_UNICAST_HOPS, 9) == 0 && option(c, IPPROTO_IPV6, IPV6_UNICAST_HOPS) == 9);
  show("too many", set(c, IPPROTO_IPV6, IPV6_UNICAST_HOPS, 256) == -EINVAL);
  show("no groups", set(c, IPPROTO_IPV6, IPV6_JOIN_GROUP, 0) == -ENOPROTOOPT);
  sys(close, c);
  c = tcp();
  v6 = at6(LOOPBACK6, 1);
  show("IPv6's to IPv4's", sys(connect, c, &v6, 28) == -EAFNOSUPPORT && set(c, IPPROTO_IPV6, IPV6_V6ONLY, 1) == -ENOPROTOOPT);
  sys(close, c);

  // Datagrams.
  i64 a = udp6(), b = udp6(), d = udp();
  bind6(a, ANY6, 0);
  port = name6(a, 0).port;
  v6 = at6(LOOPBACK6, port);
  show("to", sys(sendto, b, "one", 3, 0, &v6, 28) == 3);
  len = 28;
  show("from", sys(recvfrom, a, buf, 100, 0, &from, &len) == 3 && len == 28 && is6(from, LOOPBACK6) && from.port == name6(b, 0).port);
  show("back", sys(sendto, a, "two", 3, 0, &from, 28) == 3);
  got("got", b, 100, 0);
  v4 = at(LOOPBACK, port);
  show("by IPv4", sys(sendto, d, "three", 5, 0, &v4, 16) == 5);
  show("mapped", sys(recvfrom, a, buf, 100, 0, &from, &len) == 5 && is6(from, MAPPED));
  show("back", sys(sendto, a, "four", 4, 0, &from, 28) == 4);
  got("got", d, 100, 0);
  show("bound to IPv6", bind6(b, LOOPBACK6, 0) == -EINVAL);
  sys(close, b);
  b = udp6();
  bind6(b, LOOPBACK6, 0);
  v6 = at6(MAPPED, port);
  show("no way to IPv4", sys(sendto, b, "x", 1, 0, &v6, 28) == -ENETUNREACH);
  show("connect", connect6(b, LOOPBACK6, port) == 0 && is6(name6(b, 1), LOOPBACK6));
  sys(close, a);
  show("nobody there", send_(b, "x", 0) == 1 && send_(b, "x", 0) == -ECONNREFUSED);
  sys(close, b);
  sys(close, d);

  struct { u32 index, prefix, scope; u8 address[16]; } i[2] = {{0}};
  show("an interface's", sys(interface_addresses, i, 2) == 1 && i[0].index == 1 && i[0].prefix == 128 && i[0].scope == 0 && i[0].address[15] == 1);
  show("without room", sys(interface_addresses, 0, 0) == 1);
}

int main(int argc, char **argv) {
  on(SIGPIPE, on_pipe);
  put("TCP\n");
  streams();
  put("UDP\n");
  datagrams();
  put("IPv6\n");
  six();
  put("AF_UNIX\n");
  unix_sockets();
  return 0;
}
