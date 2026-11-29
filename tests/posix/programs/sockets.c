// Sockets: TCP and UDP on the loopback interface, and AF_UNIX ones.
#include "../sys.h"

typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
struct in { u16 family, port; u32 ip; u8 zero[8]; };
struct pollfd { int fd; short events, revents; };
struct iovec { void *base; u64 len; };
struct msghdr { void *name; u32 namelen; struct iovec *iov; u64 iovlen; void *control; u64 controllen; int flags; };

enum { UNIX = 1, INET = 2, STREAM = 1, DGRAM = 2, NONBLOCK = 04000, OOB = 1, PEEK = 2, TRUNC = 0x20, DONTWAIT = 0x40, WAITALL = 0x100, NOSIGNAL = 0x4000 };
#define LOOPBACK 0x0100007f // 127.0.0.1 in network order

static char buf[300000];
static volatile int pipes;
struct sigaction { void (*handler)(int); u64 flags; u64 mask; };
static void on_pipe(int s) { pipes++; }

static i64 tcp(void) { return sys(SYS_socket, INET, STREAM, 0); }
static i64 udp(void) { return sys(SYS_socket, INET, DGRAM | NONBLOCK, 0); }
static struct in at(u32 ip, u16 port) { return (struct in){INET, port, ip, {0}}; }
static i64 bind_to(i64 s, u32 ip, u16 port) {
  struct in a = at(ip, port);
  return sys(SYS_bind, s, &a, 16);
}
static i64 connect_to(i64 s, u16 port) {
  struct in a = at(LOOPBACK, port);
  return sys(SYS_connect, s, &a, 16);
}
static struct in name(i64 s) {
  struct in a = {0};
  u32 len = 16;
  sys(SYS_getsockname, s, &a, &len);
  return a;
}
static i64 send_(i64 s, const char *b, int flags) { return sys(SYS_sendto, s, b, length(b), flags, 0, 0); }
static i64 recv_(i64 s, u64 n, int flags) {
  i64 r = sys(SYS_recvfrom, s, buf, n, flags, 0, 0);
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
  i64 r = sys(SYS_getsockopt, s, level, which, &v, &len);
  return r < 0 ? r : v;
}
static i64 set(i64 s, int level, int which, int v) { return sys(SYS_setsockopt, s, level, which, &v, 4); }
static void polled(const char *what, i64 s) {
  struct pollfd p = {s, 0x2007, 0};
  u64 zero[2] = {0, 0};
  sys(SYS_ppoll, &p, 1, zero, 0, 8);
  showx(what, p.revents & 0xff);
}
static i64 fork(void) { return sys(SYS_clone, 17, 0, 0, 0, 0); }
static void pause_ms(i64 ms) {
  i64 t[2] = {ms / 1000, ms % 1000 * 1000000};
  sys(SYS_nanosleep, t, 0);
}
static i64 now(void) {
  i64 t[2];
  sys(SYS_clock_gettime, 1, t);
  return t[0] * 1000 + t[1] / 1000000;
}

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
  show("listen", sys(SYS_listen, l, 5));
  show("is listening", option(l, 1, 30));
  polled("listening", l);
  show("accept none", sys(SYS_fcntl, l, 4, NONBLOCK) ?: sys(SYS_accept, l, 0, 0));
  show("connect", connect_to(c, port));
  show("connect again", connect_to(c, port));
  polled("to accept", l);
  struct in from = {0};
  u32 len = 16;
  s = sys(SYS_accept, l, &from, &len);
  show("accepted", s >= 0);
  show("from", len == 16 && from.family == INET && from.ip == LOOPBACK && from.port == name(c).port);
  len = 16;
  show("peer", sys(SYS_getpeername, c, &from, &len) == 0 && from.port == port);
  polled("connected", c);

  show("sent", send_(c, "hello, socket", 0));
  polled("readable", s);
  got("peeked", s, 5, PEEK);
  got("received", s, 7, 0);
  got("rest", s, 100, 0);
  got("nothing", s, 100, DONTWAIT);
  i64 time[2] = {0, 50000};
  sys(SYS_setsockopt, s, 1, 20, time, 16);
  i64 t0 = now();
  show("times out", recv_(s, 1, 0));
  show("after a while", now() - t0 >= 45);
  // A read of all of it waits for all of it.
  if (fork() == 0) {
    pause_ms(20);
    send_(c, "first ", 0);
    pause_ms(20);
    send_(c, "second", 0);
    sys(SYS_exit_group, 0);
  }
  time[1] = 0;
  sys(SYS_setsockopt, s, 1, 20, time, 16);
  got("all", s, 12, WAITALL);
  sys(SYS_wait4, -1, 0, 0, 0);

  // More than fits: the writer waits for the reader.
  if (fork() == 0) {
    for (u64 i = 0; i < sizeof buf; i += 100) buf[i] = i / 100;
    for (int i = 0; i < 10; i++)
      if (sys(SYS_write, c, buf, sizeof buf) != sizeof buf) sys(SYS_exit_group, 1);
    sys(SYS_exit_group, 0);
  }
  u64 total = 0, wrong = 0;
  while (total < 10 * sizeof buf) {
    i64 n = sys(SYS_read, s, buf, 40000);
    if (n <= 0) break;
    u64 at = total % sizeof buf;
    for (u64 i = (at + 99) / 100 * 100; i < at + n; i += 100) wrong += (u8)buf[i - at] != (u8)(i % sizeof buf / 100);
    total += n;
  }
  int status = -1;
  sys(SYS_wait4, -1, &status, 0, 0);
  show("long", total);
  show("wrong", wrong);
  show("writer", status);
  // Until it's full.
  sys(SYS_fcntl, c, 4, NONBLOCK);
  i64 n;
  while ((n = sys(SYS_write, c, buf, sizeof buf)) > 0) total += n;
  show("full", n);
  polled("not writable", c);
  while (total > 10 * sizeof buf && (n = sys(SYS_read, s, buf, sizeof buf)) > 0) total -= n;
  show("emptied", total);
  polled("writable", c);
  sys(SYS_fcntl, c, 4, 0);

  // The urgent byte.
  send_(c, "abc", OOB);
  pause_ms(10);
  polled("urgent", s);
  got("before it", s, 10, 0);
  int mark = -1;
  sys(SYS_ioctl, s, 0x8905, &mark);
  show("at the mark", mark);
  got("urgent byte", s, 1, OOB);
  got("only once", s, 1, OOB);
  send_(c, "def", 0);
  got("after it", s, 10, 0);

  // One side ends, the other goes on.
  show("shutdown", sys(SYS_shutdown, c, 1));
  show("write after", send_(c, "x", NOSIGNAL));
  got("end", s, 1, 0);
  polled("ended", s);
  show("other way", send_(s, "still", 0));
  got("still there", c, 10, 0);
  sys(SYS_close, s);
  pause_ms(10);
  got("both ended", c, 10, 0);
  polled("over", c);
  sys(SYS_close, c);

  // Closed by the peer: the first write goes nowhere, the second says so.
  c = tcp();
  connect_to(c, port);
  s = sys(SYS_accept, l, 0, 0);
  sys(SYS_close, s);
  pause_ms(10);
  show("into the void", send_(c, "x", 0));
  pause_ms(10);
  pipes = 0;
  show("broken pipe", send_(c, "x", 0));
  show("signal", pipes);
  sys(SYS_close, c);
  // Closed with something unread: a reset.
  c = tcp();
  connect_to(c, port);
  s = sys(SYS_accept, l, 0, 0);
  send_(c, "unread", 0);
  send_(s, "answer", 0);
  pause_ms(10);
  sys(SYS_close, s);
  pause_ms(10);
  polled("reset", c);
  show("error", option(c, 1, 4));
  show("no more", option(c, 1, 4));
  got("its answer", c, 10, 0);
  sys(SYS_close, c);

  // Without waiting.
  c = sys(SYS_socket, INET, STREAM | NONBLOCK, 0);
  i64 r = connect_to(c, port);
  show("in progress", r == -115 || r == 0);
  pause_ms(10);
  polled("is connected", c);
  show("no error", option(c, 1, 4));
  sys(SYS_close, c);
  sys(SYS_close, l);
  c = sys(SYS_socket, INET, STREAM | NONBLOCK, 0);
  r = connect_to(c, port);
  pause_ms(10);
  show("refused later", r == -111 ? -111 : -option(c, 1, 4));
  sys(SYS_close, c);

  show("reuse", set(other, 1, 2, 1) ?: option(other, 1, 2));
  show("no delay", set(other, 6, 1, 1) ?: option(other, 6, 1));
  show("no such option", set(other, 6, 999, 1));
  show("type", option(other, 1, 3));
  show("domain", option(other, 1, 39));
  show("protocol", option(other, 1, 38));
  show("shutdown unconnected", sys(SYS_shutdown, other, 2));
  show("accept unconnected", sys(SYS_accept, other, 0, 0));
  show("not a socket", sys(SYS_listen, 1, 5));
  show("no such family", sys(SYS_socket, 99, STREAM, 0));
  show("no such protocol", sys(SYS_socket, INET, STREAM, 17));
  sys(SYS_close, other);
}

static void datagrams(void) {
  i64 a = udp(), b = udp(), c = udp();
  bind_to(a, LOOPBACK, 0);
  bind_to(b, LOOPBACK, 0);
  struct in an = name(a), bn = name(b), from = {0};
  u32 len = 16;
  show("no address", send_(a, "x", 0));
  polled("a datagram socket", a);
  show("to", sys(SYS_sendto, a, "one", 3, 0, &bn, 16));
  show("to", sys(SYS_sendto, a, "", 0, 0, &bn, 16));
  show("to", sys(SYS_sendto, a, "a longer one", 12, 0, &bn, 16));
  int n = -1;
  sys(SYS_ioctl, b, 0x541b, &n);
  show("next", n);
  show("got", sys(SYS_recvfrom, b, buf, 100, 0, &from, &len));
  show("from", from.port == an.port && from.ip == LOOPBACK && len == 16);
  got("empty", b, 100, 0);
  struct iovec v = {buf, 4};
  struct msghdr m = {&from, 16, &v, 1, 0, 0, 0};
  show("cut", sys(SYS_recvmsg, b, &m, TRUNC));
  showx("flags", m.flags);
  show("none", recv_(b, 100, 0));

  show("connect", sys(SYS_connect, b, &an, 16));
  show("wrong sender", sys(SYS_sendto, c, "wrong", 5, 0, &bn, 16));
  show("right sender", sys(SYS_sendto, a, "right", 5, 0, &bn, 16));
  got("only", b, 100, 0);
  got("only", b, 100, 0);
  show("connected", send_(b, "back", 0));
  got("came", a, 100, 0);
  sys(SYS_close, a);
  show("nobody there", send_(b, "x", 0));
  polled("an error", b);
  show("refused", send_(b, "x", 0));
  show("refused", recv_(b, 1, 0));
  struct in none = {0};
  show("disconnect", sys(SYS_connect, b, &none, 16));
  len = 16;
  show("no peer", sys(SYS_getpeername, b, &from, &len));
  i64 d = udp();
  a = udp();
  bind_to(a, LOOPBACK, 0);
  an = name(a);
  show("in use", bind_to(d, LOOPBACK, an.port));
  show("in use", bind_to(d, 0, an.port));
  set(a, 1, 2, 1);
  set(d, 1, 2, 1);
  show("reused", bind_to(d, 0, an.port));
  struct in all = at(0xffffffff, 1);
  show("broadcast", sys(SYS_connect, d, &all, 16));
  show("too long", sys(SYS_sendto, d, buf, 70000, 0, &bn, 16));
  show("listen", sys(SYS_listen, d, 1));
  show("shutdown", sys(SYS_shutdown, d, 2));
  sys(SYS_close, b);
  sys(SYS_close, c);
  sys(SYS_close, d);
}

static void unix_sockets(void) {
  int s[2], p[2];
  show("pair", sys(SYS_socketpair, UNIX, STREAM, 0, s));
  send_(s[0], "one two", 0);
  got("stream", s[1], 3, 0);
  got("stream", s[1], 30, 0);
  // A pipe's end, sent along.
  sys(SYS_pipe2, p, 0);
  struct { u64 len; int level, type, fd, pad; } ctl = {20, 1, 1, p[0], 0};
  char byte = '!';
  struct iovec v = {&byte, 1};
  struct msghdr m = {0, 0, &v, 1, &ctl, sizeof ctl, 0};
  show("sent", sys(SYS_sendmsg, s[0], &m, 0));
  sys(SYS_close, p[0]);
  sys(SYS_write, p[1], "through a sent pipe", 19);
  ctl.fd = -1;
  show("received", sys(SYS_recvmsg, s[1], &m, 0));
  i64 n = sys(SYS_read, ctl.fd, buf, 100);
  buf[n > 0 ? n : 0] = 0;
  put(buf);
  put("\n");
  send_(s[0], "unread", 0);
  sys(SYS_close, s[1]);
  polled("closed", s[0]);
  got("reset", s[0], 1, 0);
  got("end", s[0], 1, 0);
  show("broken pipe", send_(s[0], "x", NOSIGNAL));
  sys(SYS_socketpair, UNIX, DGRAM, 0, s);
  send_(s[0], "one", 0);
  send_(s[0], "two", 0);
  got("packet", s[1], 100, 0);
  got("cut", s[1], 2, 0);
  got("none", s[1], 2, DONTWAIT);
  struct { u16 family; char path[8]; } un = {UNIX, "/tmp/s"};
  i64 l = sys(SYS_socket, UNIX, STREAM, 0), c = sys(SYS_socket, UNIX, STREAM, 0);
  show("not there", sys(SYS_connect, c, &un, sizeof un));
  show("bind", sys(SYS_bind, l, &un, sizeof un));
  show("no listener", sys(SYS_connect, c, &un, sizeof un));
  sys(SYS_listen, l, 0);
  show("connect", sys(SYS_connect, c, &un, sizeof un));
  i64 x = sys(SYS_socket, UNIX, STREAM | NONBLOCK, 0);
  show("no room", sys(SYS_connect, x, &un, sizeof un));
  i64 a = sys(SYS_accept, l, 0, 0);
  show("room", sys(SYS_connect, x, &un, sizeof un));
  sys(SYS_shutdown, c, 1);
  got("end", a, 1, 0);
  sys(SYS_unlinkat, AT_FDCWD, "/tmp/s", 0);
}

int main(int argc, char **argv) {
  struct sigaction act = {on_pipe, 0, 0};
  sys(SYS_rt_sigaction, 13, &act, 0, 8);
  put("TCP\n");
  streams();
  put("UDP\n");
  datagrams();
  put("AF_UNIX\n");
  unix_sockets();
  return 0;
}
