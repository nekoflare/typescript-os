// Users: who a process is, what others' files and processes let it do, and
// programs with set-ID bits. (It's started by root.)
#include "../sys.h"

static i64 make(const char *path, int mode) {
  i64 fd = sys(open, AT_FDCWD, path, O_WRONLY | O_CREAT | O_TRUNC, mode);
  if (fd >= 0) {
    sys(write, fd, "x", 1);
    sys(close, fd);
  }
  return fd < 0 ? fd : 0;
}
static i64 may_open(const char *path, int flags) {
  i64 fd = sys(open, AT_FDCWD, path, flags, 0);
  if (fd >= 0) sys(close, fd);
  return fd < 0 ? fd : 0;
}
static int mode_of(const char *path) {
  struct stat st;
  return sys(stat, AT_FDCWD, path, &st, 0) == 0 ? (int)(st.st_mode & 07777) : -1;
}
/** Copies a program, as what it's to be. */
static void copy(const char *from, const char *to, int mode) {
  static char b[65536];
  i64 in = sys(open, AT_FDCWD, from, O_RDONLY, 0), out = sys(open, AT_FDCWD, to, O_WRONLY | O_CREAT, 0700), n;
  while ((n = sys(read, in, b, sizeof b)) > 0) sys(write, out, b, n);
  sys(close, in);
  sys(close, out);
  sys(chmod, AT_FDCWD, to, mode, 0);
}
static void ids(const char *what) {
  put(what);
  for (int i = 0; i < 6; i++) {
    put(" ");
    dec(sys(get_id, i));
  }
  put("\n");
}
/** Whether the kernel told the program that it has rights its caller hasn't (AT_SECURE). */
static int secure(char **argv) {
  char **p = argv;
  while (*p) p++;
  for (p++; *p; p++) {}
  for (u64 *a = (u64 *)(p + 1); a[0]; a += 2)
    if (a[0] == 23) return (int)a[1];
  return -1;
}
static void child(const char *path, const char *arg) {
  i64 pid = fork();
  if (pid == 0) {
    const char *args[] = {path, arg, 0}, *env[] = {0};
    // (What it isn't given for standard input and output it gets anyway, where it acts for somebody else.)
    sys(close, 0);
    quit((int)-sys(exec, AT_FDCWD, path, args, env));
  }
  wait_for(pid);
  show("status", waited.si_status);
}

static void as_user(void) {
  int groups[] = {50, 60};
  show("groups", sys(set_groups, 2, groups));
  show("group", sys(set_ids, 1, 1000, 1000, 1000));
  show("user", sys(set_ids, 0, 1000, 1000, 1000));
  ids("ids");
  show("root again", sys(set_ids, 0, 0, 0, 0));
  show("groups", sys(set_groups, 0, 0));
  show("secret", may_open("/tmp/secret", O_RDONLY));
  show("a group's, to read", may_open("/tmp/groups", O_RDONLY));
  show("a group's, to write", may_open("/tmp/groups", O_WRONLY));
  show("everybody's", may_open("/tmp/open", O_RDONLY));
  show("chmod", sys(chmod, AT_FDCWD, "/tmp/open", 0777, 0));
  show("chown", sys(chown, AT_FDCWD, "/tmp/open", 1000, -1, 0));
  show("unlink", sys(unlink, AT_FDCWD, "/tmp/open", 0));
  show("make in /", make("/mine", 0644));
  show("make in /tmp", make("/tmp/mine", 0644));
  show("give away", sys(chown, AT_FDCWD, "/tmp/mine", 0, -1, 0));
  show("to a group of one's", sys(chown, AT_FDCWD, "/tmp/mine", -1, 50, 0));
  show("to another group", sys(chown, AT_FDCWD, "/tmp/mine", -1, 70, 0));
  show("set-group-ID", sys(chmod, AT_FDCWD, "/tmp/mine", 02755, 0));
  showx("mode", mode_of("/tmp/mine"));
  sys(chmod, AT_FDCWD, "/tmp/mine", 06777, 0);
  show("write", may_open("/tmp/mine", O_WRONLY | O_TRUNC));
  showx("mode", mode_of("/tmp/mine"));
  show("kill init", sys(kill, 1, SIGKILL));
  i64 parent = sys(get_ppid);
  show("kill root's", sys(kill, parent, SIGTERM));
  unsigned char address[16] = {AF_INET, 0, 0, 80, 127, 0, 0, 1};
  i64 s = sys(socket, AF_INET, SOCK_STREAM, 0);
  show("low port", sys(bind, s, address, sizeof address));
  sys(close, s);
  show("hostname", sys(sethostname, "mine", 4));
  show("power", sys(power, 0));
  show("chroot", sys(chroot, AT_FDCWD, "/tmp"));
  child("/tmp/set-user", "ids");
  child("/tmp/set-group", "ids");
  child("/tmp/plain", "ids");
  quit(0);
}

int main(int argc, char **argv) {
  if (argc > 1) {
    ids(argv[0]);
    show("secure", secure(argv));
    struct stat st;
    show("standard input", sys(stat, 0, 0, &st, 0));
    return 0;
  }
  ids("ids");
  show("parent", sys(get_ppid));
  make("/tmp/secret", 0600);
  make("/tmp/open", 0644);
  make("/tmp/groups", 0640);
  show("to a group", sys(chown, AT_FDCWD, "/tmp/groups", -1, 60, 0));
  copy(argv[0], "/tmp/set-user", 04755);
  copy(argv[0], "/tmp/set-group", 02755);
  copy(argv[0], "/tmp/plain", 0755);
  // Who's at the other end of a socket: root listens, a user connects, and another becomes of it.
  struct { unsigned short family; char path[108]; } a = {AF_UNIX, "/tmp/who"};
  int pair[2];
  unsigned uid = 7, gid = 7;
  i64 l = sys(socket, AF_UNIX, SOCK_STREAM, 0), d = sys(socket, AF_UNIX, SOCK_DGRAM, 0), in = sys(socket, AF_INET, SOCK_STREAM, 0);
  sys(bind, l, &a, sizeof a);
  sys(chmod, AT_FDCWD, "/tmp/who", 0666, 0);
  show("nobody there", sys(getpeereid, l, &uid, &gid));
  show("a datagram socket", sys(getpeereid, d, &uid, &gid));
  show("an internet one", sys(getpeereid, in, &uid, &gid));
  sys(listen, l, 5);
  i64 pid = fork();
  if (pid == 0) {
    i64 c = sys(socket, AF_UNIX, SOCK_STREAM, 0);
    sys(set_ids, 1, -1, 20, -1);
    sys(set_ids, 0, -1, 10, -1);
    sys(connect, c, &a, sizeof a);
    sys(set_ids, 0, -1, 0, -1);
    uid = gid = 7;
    quit(sys(getpeereid, c, &uid, &gid) == 0 && uid == 0 && gid == 0);
  }
  i64 c = sys(accept, l, 0, 0, 0);
  show("the peer", sys(getpeereid, c, &uid, &gid));
  show("user", uid);
  show("group", gid);
  wait_for(pid);
  show("who listened", waited.si_status);
  sys(set_ids, 0, -1, 30, -1);
  sys(socketpair, AF_UNIX, SOCK_STREAM, 0, pair);
  sys(set_ids, 0, -1, 0, -1);
  show("of a pair", sys(getpeereid, pair[1], &uid, &gid));
  show("user", uid);
  // A root of its own: "/", ".." and absolute links stay in it.
  sys(mkdir, AT_FDCWD, "/tmp/jail", 0755);
  sys(mkdir, AT_FDCWD, "/tmp/jail/etc", 0755);
  make("/tmp/jail/etc/inside", 0644);
  sys(symlink, "/etc", AT_FDCWD, "/tmp/jail/link");
  pid = fork();
  if (pid == 0) {
    char where[64];
    sys(chdir, AT_FDCWD, "/tmp/jail/etc");
    show("chroot", sys(chroot, AT_FDCWD, "/tmp/jail"));
    show("inside", may_open("/etc/inside", O_RDONLY));
    show("above the root", may_open("/../../etc/inside", O_RDONLY));
    show("through a link", may_open("/link/inside", O_RDONLY));
    show("outside", may_open("/tmp/secret", O_RDONLY));
    show("relative", may_open("inside", O_RDONLY));
    show("getcwd", sys(getcwd, where, sizeof where) != 0);
    show(where, 0);
    show("not a directory", sys(chroot, AT_FDCWD, "/etc/inside"));
    quit(0);
  }
  wait_for(pid);
  show("status", waited.si_status);
  show("still outside", may_open("/tmp/jail/etc/inside", O_RDONLY));
  pid = fork();
  if (pid == 0) as_user();
  wait_for(pid);
  show("status", waited.si_status);
  showx("secret's mode", mode_of("/tmp/secret"));
  return 0;
}
